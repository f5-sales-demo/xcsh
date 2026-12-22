"""Correlate independently read audit evidence with the installed runtime."""

# ruff: noqa: ANN001, ANN201 -- The installed journal and wire evidence are JSON.
from __future__ import annotations

import contextlib
import re
from collections import Counter


def compound_scope_matches(expected, audit):
    """Require the exact window and scope in the requested or returned operation."""
    return (
        audit.get("mode"),
        audit.get("namespace"),
        audit.get("startTime"),
        audit.get("endTime"),
    ) == ("activity", expected.namespace, expected.start, expected.end)


def compound_filters_match(expected, filters, actor):
    """Keep the exact actor, resource, outcome and half-open interval together."""
    resources = filters.get("resources")
    if not isinstance(resources, list) or len(resources) != 1:
        return False
    resource = resources[0]
    kind = re.sub(r"^.*\.([a-z][a-z0-9_]*)\.Object$", r"\1", resource.get("kind", ""))
    return (
        (kind.removeprefix("ves_io_"), resource.get("name"))
        == (expected.kind, expected.name)
        and filters.get("actors") == [actor]
        and filters.get("outcome") == "successful"
        and filters.get("excludeEnd") is True
    )


def compound_pages_match(expected, pages, actual):
    """Verify the ordered request IDs, scope, bounds and scroll lineage."""
    if not pages or len(pages) != len(actual):
        return False
    route = f"/api/data/namespaces/{expected.namespace}/audit_logs"
    seen = set()
    for index, (page, observed) in enumerate(zip(pages, actual, strict=True)):
        key = observed.get("requestId")
        path = route + ("/scroll" if index else "")
        if (
            not key
            or key in seen
            or (page.get("requestId"), page.get("path"), page.get("status"))
            != (key, path, 200)
        ):
            return False
        body = observed.get("body") or {}
        if (
            observed.get("method"),
            observed.get("path"),
            observed.get("status"),
            body.get("namespace"),
        ) != ("POST", path, 200, expected.namespace):
            return False
        if index:
            if not body.get("scroll_id") or body["scroll_id"] != actual[index - 1].get(
                "cursor"
            ):
                return False
        elif (
            body.get("start_time"),
            body.get("end_time"),
            body.get("query", "{}"),
        ) != (expected.start, expected.end, "{}"):
            return False
        seen.add(key)
    return True


def compound_audit_verified(expected, calls, actual, results):
    """Bind an exact journal call to a complete scan and every independent event."""
    if len(calls) != 1 or len(results) != 1:
        return False
    call, result = calls[0], results[0]
    arguments = call.get("arguments") or {}
    audit = arguments.get("audit") or {}
    if (
        not call.get("id")
        or call["id"] != result.get("toolCallId")
        or arguments.get("method") != "POST"
    ):
        return False
    if not compound_scope_matches(expected, audit):
        return False
    details = result.get("details") or {}
    report = details.get("audit") or {}
    totals = (report.get("coverage"), report.get("scanned"), report.get("matching"))
    pages = report.get("pages") or []
    if (
        not compound_scope_matches(expected, report)
        or report.get("omitted")
        or totals != ("complete", expected.scanned, str(expected.scanned))
    ):
        return False
    if (
        not compound_pages_match(expected, pages, actual)
        or details.get("requestId") != pages[0]["requestId"]
    ):
        return False
    return compound_events_match(expected, report) and compound_call_filters_match(
        expected, audit, report
    )


def compound_call_filters_match(expected, audit, report):
    """Recognize a masked account only when the verified events carry the same label."""
    if compound_filters_match(expected, audit, expected.actor):
        return True
    actors = audit.get("actors") or []
    if len(actors) != 1:
        return False
    label = actors[0]
    return (
        isinstance(label, str)
        and bool(re.fullmatch(r"#[a-zA-Z0-9]+#", label))
        and {change.get("actor") for change in report["changes"]} == {label}
        and (report.get("filters") or {}).get("actors") == actors
        and compound_filters_match(expected, audit, label)
    )


def compound_events_match(expected, report):
    """Reconcile the exact folded event set and its recorded account label."""
    changes = report.get("changes") or []
    events = Counter(
        (
            entry.get("reference"),
            entry.get("time"),
            entry.get("operation"),
            entry.get("status"),
        )
        for entry in changes
    )
    if events != Counter(expected.events):
        return False
    labels = {entry.get("actor") for entry in changes}
    return (
        len(labels) == 1
        and all(labels)
        and all(
            entry.get("resource") == {"kind": expected.kind, "name": expected.name}
            and entry.get("outcome") == "successful"
            for entry in changes
        )
        and any(
            compound_filters_match(expected, report.get("filters") or {}, actor)
            for actor in labels | {expected.actor}
        )
    )


def audit_buckets_match(expected, rows):
    """Match visible labels exactly and reconcile the counts of distinct masked buckets."""
    remaining = expected.copy()
    masked = []
    seen = set()
    for row in rows:
        label, count = row["key"], int(row["count"])
        if label in seen:
            return False
        seen.add(label)
        if label in remaining:
            if remaining.pop(label) != count:
                return False
        elif re.fullmatch(r"#[A-Z0-9]{4}#", label):
            masked.append(count)
        else:
            return False
    return Counter(masked) == Counter(remaining.values())


def audit_records_verified(expected, actual, results):
    """Correlate the canonical USER aggregation with its exact independently observed buckets."""
    if len(actual) != 1:
        return False
    wire = actual[0]
    groups = (wire.get("body") or {}).get("aggs") or {}
    if len(groups) != 1:
        return False
    name, request_group = next(iter(groups.items()))
    if request_group != {"field_aggregation": {"field": "USER", "topk": 100}}:
        return False
    for result in results:
        detail = result.get("details") or {}
        if not wire.get("requestId") or wire["requestId"] != detail.get("requestId"):
            continue
        aggregate = detail.get("auditAggregation") or {}
        group = (aggregate.get("aggs") or {}).get(name) or {}
        with contextlib.suppress(ValueError, TypeError, KeyError):
            if (
                int(aggregate["total_hits"]) == expected.total
                and group.get("coverage") == expected.coverage
                and audit_buckets_match(expected.buckets, group["buckets"])
            ):
                return True
    return False
