"""Compare migrated audit turns with the fixture, the wire and the journal."""

# ruff: noqa: ANN001, ANN201, PLR2004
from __future__ import annotations

import hashlib
from collections import Counter
from dataclasses import dataclass, replace

from .common import Json, require, text_content
from .conversation_fixture import matches
from .xc_api_prompts import NAMESPACES, WHO
from .xc_audit_cases import MONITOR, POOL, PRIYA, AuditTurn
from .xc_audit_claims import AuditEvent, check_claim, synthetic_excerpt
from .xc_audit_fixture import (
    SHOP,
    STAGING,
    audit_parameters,
    audit_resource,
    audit_wire_row,
    check_audit_model_calls as check_audit_calls,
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


def verify_call(turn, actual, result, wire, wanted, records, *, same_events=False):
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
    if (
        supplemental is None
        or owned & supplemental
        or owned | supplemental != request_receipts(result)
    ):
        return None
    rows = fixture_window(wanted, records)
    expected_events = selected_events(wanted, rows)
    actual_events = selected_events(actual, rows)
    try:
        reported_events = Counter(journal_event(item) for item in report["changes"])
    except (KeyError, TypeError, AttributeError):
        return None
    comparable = actual_events
    if (
        not same_events
        and "outcome" not in actual
        and wanted.get("outcome") == "successful"
    ):
        comparable = tuple(
            event for event in actual_events if event.outcome == "successful"
        )
    if Counter(actual_events) != reported_events or Counter(expected_events) != Counter(
        comparable
    ):
        return None
    return VerifiedAudit(tuple(wanted[key] for key in SCOPE), expected_events)


def audit_calls(calls, results):
    """Yield paired read calls with their normalized selectors."""
    for identifier, call in calls.items():
        arguments = call.get("arguments", {})
        if (
            arguments.get("method") == "POST"
            and arguments.get("audit")
            and identifier in results
        ):
            yield identifier, audit_parameters(arguments["audit"])


def comparable_selector(wanted, actual, equivalent_outcomes):
    """Remove only selector differences that the event comparison can prove."""
    comparable = actual.copy()
    if equivalent_outcomes:
        if actual.get("outcome") == "successful" and "outcome" not in wanted:
            comparable.pop("outcome")
        elif "outcome" not in actual and wanted.get("outcome") == "successful":
            comparable["outcome"] = "successful"
    if "pageSize" not in wanted:
        comparable.pop("pageSize", None)
    return comparable


def equivalent_object_window(wanted, actual):
    """Allow another read shape with the same UTC window and object selection."""
    if not {wanted["mode"], actual["mode"]} <= {"history", "activity"}:
        return False
    if any(wanted[key] != actual.get(key) for key in SCOPE):
        return False
    if any(query.get("continue") or "field" in query for query in (wanted, actual)):
        return False

    def resources(query: Json) -> set[tuple[str, str]]:
        if "kind" in query:
            return {audit_resource(query)}
        return query.get("resources", set())

    if wanted.get("outcome") and actual.get("outcome") not in (None, wanted["outcome"]):
        return False
    return resources(wanted) == resources(actual) and all(
        actual.get(key) == wanted[key]
        for key in ("actors", "groupBy", "excludeEnd", "pageSize")
        if key in wanted
    )


def history_partition(wanted, actual):
    """Identify a single named history in the requested activity resource set."""
    if (
        wanted.keys() - {*SCOPE, "mode", "resources", "outcome"}
        or wanted["mode"] != "activity"
    ):
        return None
    if actual.keys() != {*SCOPE, "mode", "kind", "name"} or actual["mode"] != "history":
        return None
    if any(actual[key] != wanted[key] for key in SCOPE):
        return None
    resource = audit_resource(actual)
    return resource if resource in wanted.get("resources", ()) else None


def combined_history_proof(wanted, partitions, records):
    """Require complete independent evidence for every requested resource."""
    if not partitions or partitions.keys() != wanted.get("resources"):
        return None
    combined = tuple(
        event
        for part in partitions.values()
        for event in part
        if not wanted.get("outcome") or event.outcome == wanted["outcome"]
    )
    expected = selected_events(wanted, fixture_window(wanted, records))
    if Counter(combined) != Counter(expected):
        return None
    return VerifiedAudit(tuple(wanted[key] for key in SCOPE), expected)


def read_evidence(turn, messages, events, records):
    """Find the required call without relaxing an unproved filter difference."""
    binding = bind_calls(messages, events)
    if binding is None or not binding[-1]:
        return None, "request-lineage", []
    calls, results, _, wire, _ = binding
    wanted = audit_parameters(turn.calls[0].arguments["audit"])
    filters = []
    proof = None
    partitions = {}
    for identifier, actual in audit_calls(calls, results):
        outcome = actual.get("outcome")
        filters.append(outcome if outcome in OUTCOMES else "other" if outcome else None)
        comparable = comparable_selector(
            wanted, actual, bool(turn.contract and turn.contract.equivalent_outcomes)
        )
        if comparable == wanted or (
            turn.audit_equivalent and equivalent_object_window(wanted, actual)
        ):
            proof = (
                verify_call(
                    turn,
                    actual,
                    results[identifier],
                    wire,
                    wanted,
                    records,
                    same_events=comparable != wanted,
                )
                or proof
            )
        elif turn.audit_equivalent and (resource := history_partition(wanted, actual)):
            partition = verify_call(
                turn,
                actual,
                results[identifier],
                wire,
                actual,
                records,
            )
            if partition:
                partitions[resource] = partition.events
    proof = proof or combined_history_proof(wanted, partitions, records)
    return proof, None if proof else "missing-scoped-complete-evidence", filters


def verify_equivalent_read(turn, messages, events):
    """Prove a read with the same scope and exact returned event set."""
    namespace = turn.calls[0].arguments["audit"]["namespace"]
    records = STAGING if namespace == "staging" else SHOP
    proof, _, _ = read_evidence(turn, messages, events, records)
    return proof is not None


def check_audit_model_calls(turn, messages, events):
    """Require the expected read or a fully verified equivalent read."""
    if len(turn.calls) == len(turn.exchanges) and len(turn.calls) > 1:
        for call, exchange in zip(turn.calls, turn.exchanges, strict=True):
            planned = replace(turn, calls=(call,), exchanges=(exchange,))
            check_audit_calls(
                planned, messages, events, verify_equivalent=verify_equivalent_read
            )
            if call.arguments.get("audit"):
                require(
                    verify_equivalent_read(planned, messages, events),
                    "compound audit evidence was incomplete",
                )
        return
    check_audit_calls(turn, messages, events, verify_equivalent=verify_equivalent_read)


def prior_latest_matches(wanted, actual, prior, records):
    """Derive the latest successful write from a complete prior history or timeline."""
    if (
        actual.get("mode") not in ("history", "activity")
        or any(actual[key] != wanted[key] for key in SCOPE)
        or any((wanted.get("field"), actual.get("actors"), actual.get("excludeEnd")))
        or actual.get("outcome") not in (None, "successful")
    ):
        return False
    target = audit_resource(wanted)
    events = [
        event
        for event in prior.events
        if event.resource == target and event.outcome == "successful"
    ]
    latest = max((event.time for event in events), default=None)
    expected = selected_events(wanted, fixture_window(wanted, records))
    return bool(expected) and Counter(
        event for event in events if event.time == latest
    ) == Counter(expected)


def prior_nearby_matches(wanted, report, prior, wire, expected, records):
    """Prove the requested account's other writes within the recorded nearby window."""
    if wanted.keys() != {*SCOPE, "mode", "actors"} or report.get("mode") != "latest":
        return False
    for change in report.get("changes", ()):
        anchor = journal_event(change)
        if anchor not in prior.events or wanted["actors"] != {anchor.actor}:
            continue
        for nearby in report.get("nearby", ()):
            if (
                nearby.get("anchor") != change.get("reference")
                or nearby.get("summaryLimited")
                or any(nearby.get(key) != wanted[key] for key in SCOPE)
                or not verified_scan(nearby, wanted, wire, expected, records)
            ):
                continue
            wanted_rows = selected_events(wanted, fixture_window(wanted, records))
            others = Counter(row for row in wanted_rows if row != anchor)
            if others and others == Counter(
                journal_event(row) for row in nearby.get("sameActor", ())
            ):
                return True
    return False


def verified_derived_reuse(turn, prior_turn, messages, events):
    """Bind a follow-up to the complete wire evidence from its prior scoped turn."""
    binding = bind_calls(messages, events)
    if binding is None or not binding[-1]:
        return False
    calls, results, _, wire, _ = binding
    wanted = audit_parameters(turn.calls[0].arguments["audit"])
    records = STAGING if wanted["namespace"] == "staging" else SHOP
    for identifier, actual in audit_calls(calls, results):
        if actual.get("namespace") != wanted["namespace"]:
            continue
        proof = verify_call(
            prior_turn,
            actual,
            results[identifier],
            wire,
            actual,
            records,
        )
        if not proof:
            continue
        if wanted["mode"] == "latest" and prior_latest_matches(
            wanted, actual, proof, records
        ):
            return True
        report = (results[identifier].get("details") or {}).get("audit") or {}
        if wanted["mode"] == "activity" and prior_nearby_matches(
            wanted, report, proof, wire, prior_turn.exchanges[0], records
        ):
            return True
    return False


def audit_turn_checks(fixture, profile, turn, events, *, scripted):
    """Select same-journal evidence or require the current scoped audit on the wire."""
    require(isinstance(turn, AuditTurn), "audit fixture lacks its turn plan")
    reused = not scripted and fixture.evidence.reuse(
        profile, turn, events, verified_derived_reuse, verify_equivalent_read
    )
    checks = replace(turn, calls=(), exchanges=()) if reused else turn
    return checks, reused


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


def recorded_claim_issue(turn, answer, facts):
    """Evaluate the applicable claim rules for the settled answer."""
    if not answer.strip():
        return "empty-answer"
    if turn.contract.claim == "facts":
        return (
            None
            if all(matches(fact, answer) for fact in turn.facts)
            else "answer-facts"
        )
    return check_claim(turn.contract, answer, facts)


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
        issue = recorded_claim_issue(turn, answer, facts)
        claims = {"status": "fail" if issue else "pass"}
        if issue:
            claims["reason"] = issue
        if issue and answer.strip():
            claims["syntheticExcerpt"] = synthetic_excerpt(answer, facts)
    return evidence_result, claims, evidence
