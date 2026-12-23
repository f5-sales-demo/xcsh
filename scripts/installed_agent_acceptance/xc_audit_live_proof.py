"""Correlate independently read audit evidence with the installed runtime."""

# ruff: noqa: ANN001, ANN201 -- The installed journal and wire evidence are JSON.
from __future__ import annotations

import contextlib
import re
from collections import Counter

from .common import compact

ACCOUNT_LABEL = re.compile(r"#[A-Z0-9]{4}#")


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
        and bool(ACCOUNT_LABEL.fullmatch(label))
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


def rendered_audit_buckets(expected, buckets, answer, rendered):
    """Bind masked journal labels to the exact recorded users displayed in the answer."""
    screen = compact(rendered)
    if expected == buckets:
        return compact(answer) in screen
    if len(expected) != len(buckets):
        return False
    clear = expected.keys() & buckets.keys()
    if any(expected[key] != buckets[key] for key in clear):
        return False
    masked = {key: buckets[key] for key in buckets.keys() - clear}
    if any(not ACCOUNT_LABEL.fullmatch(key) for key in masked):
        return False

    recorded = sorted(expected.keys() - clear, key=lambda key: (-len(key), key))
    markers = {key: f"xcshauditaccount{index}end" for index, key in enumerate(recorded)}
    if any(marker in screen for marker in markers.values()):
        return False
    literals = "|".join(map(re.escape, recorded))
    with_labels = re.sub(
        rf"(?<![\w.@+/-])(?:{literals})(?![\w@+/-]|\.[\w-])",
        lambda match: f" {markers[match.group()]} ",
        rendered,
    )
    return masked_bucket_answer(expected, masked, markers, answer, compact(with_labels))


def masked_bucket_answer(expected, masked, markers, answer, rendered):
    """Check the whole answer and require a distinct displayed identity per label."""
    names: dict[str, str] = {}
    pattern = []
    for piece in re.split(r"(#[A-Z0-9]{4}#)", answer):
        if piece in names:
            pattern.append(f"(?P={names[piece]})")
        elif piece in masked:
            choices = [
                marker
                for key, marker in markers.items()
                if expected[key] == masked[piece]
            ]
            if not choices:
                return False
            names[piece] = f"account{len(names)}"
            pattern.append(f"(?P<{names[piece]}>{'|'.join(sorted(choices))})")
        elif words := compact(piece):
            pattern.append(re.escape(words))
    if names.keys() != masked.keys():
        return False
    match = re.search(rf"(?<!\w){' '.join(pattern)}(?!\w)", rendered)
    return bool(match and len(set(match.groups())) == len(masked))


def audit_records_verified(expected, actual, results, answer, rendered):
    """Correlate the canonical USER aggregation with its independent buckets."""
    if len(actual) != 1 or len(results) != 1:
        return False
    wire = actual[0]
    groups = (wire.get("body") or {}).get("aggs") or {}
    if len(groups) != 1:
        return False
    name, request_group = next(iter(groups.items()))
    if request_group != {"field_aggregation": {"field": "USER", "topk": 100}}:
        return False
    detail = results[0].get("details") or {}
    if not wire.get("requestId") or wire["requestId"] != detail.get("requestId"):
        return False
    aggregate = detail.get("auditAggregation") or {}
    group = (aggregate.get("aggs") or {}).get(name) or {}
    with contextlib.suppress(ValueError, TypeError, KeyError):
        rows = group["buckets"]
        buckets = {bucket["key"]: int(bucket["count"]) for bucket in rows}
        return (
            len(buckets) == len(rows)
            and (int(aggregate["total_hits"]), group.get("coverage"))
            == (expected.total, expected.coverage)
            and rendered_audit_buckets(expected.buckets, buckets, answer, rendered)
        )
    return False
