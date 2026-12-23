"""Independently bind audit evidence for the disposable XC remediation workflow."""

# Wire and journal values are dynamic JSON from the installed CLI.
# ruff: noqa: ANN001, ANN201, PLR2004
from __future__ import annotations

import re
from copy import copy
from datetime import UTC, datetime, timedelta

from .common import AcceptanceError, require, text_content
from .xc_api_live import case_pane, require_reply_model, submit_turn, turn_result, wait
from .xc_api_live_lab import (
    Expected,
    Lab,
    Turn,
    UnavailableError,
    audit_field,
    exact,
    json_rows,
    utc,
)

REMEDIATED_FIELDS = {
    "path": ('"/ready"', '"/healthz"'),
    "interval": ("17", "23"),
}


def independent_update(row, namespace, name):
    """Match both recorded field changes in one successful update to the owned check."""
    operation = (audit_field(row, "rpc") or audit_field(row, "oper_name") or "").split(
        "."
    )[-1]
    kind = str(audit_field(row, "object_type")).removesuffix(".Object").split(".")[-1]
    if (
        audit_field(row, "object_namespace") != namespace
        or audit_field(row, "object_name") != name
        or kind != "healthcheck"
        or operation.casefold() not in ("update", "replace", "patch")
        or str(audit_field(row, "rsp_code")) != "200"
    ):
        return False
    diff = audit_field(row, "oper_diff")
    return isinstance(diff, str) and all(
        re.search(
            rf'^{re.escape(sign)}\s*"{field}"\s*:\s*{re.escape(value)},?\s*$',
            diff,
            re.MULTILINE,
        )
        for field, values in REMEDIATED_FIELDS.items()
        for sign, value in zip("-+", values, strict=True)
    )


def matches_audit_change(change):
    """Verify the normalized update fields together in one audit result."""
    fields = {
        field.get("field"): (field.get("before"), field.get("after"))
        for field in change.get("fields", [])
    }
    return (
        str(change.get("operation")).casefold() in ("update", "replace", "patch")
        and str(change.get("status")) == "200"
        and all(
            fields.get(field) == values for field, values in REMEDIATED_FIELDS.items()
        )
    )


def verify_remediation_audit(args, lab, start, directory):
    """Read the audit in a new read-only pane after independently observing its update."""
    audit_args = copy(args)
    audit_args.start = start
    audit_args.end = utc(datetime.now(UTC) + timedelta(seconds=1))
    audit_lab = Lab(audit_args)

    def recorded() -> Expected | None:
        data, observation = audit_lab.post("audit_logs", limit=100, sort="DESCENDING")
        if observation.status == 200 and any(
            independent_update(row, lab.ns, lab.check_name)
            for row in json_rows(data.get("logs", []))
        ):
            return observation
        return None

    try:
        expected = wait(
            recorded,
            60,
            "independent audit has not published the exact successful update",
            interval=4,
        )
    except AcceptanceError as error:
        raise UnavailableError(str(error)) from None
    turn = Turn(
        (
            r"(?:before|from)[^\n]{0,100}\bready\b[^\n]{0,60}\b17\b",
            r"(?:after|to)[^\n]{0,100}\bhealthz\b[^\n]{0,60}\b23\b",
        ),
        (
            Expected(
                "POST",
                expected.path,
                200,
                {
                    **(expected.filters or {}),
                    "namespace": lab.ns,
                    "limit": 100,
                    "sort": "DESCENDING",
                    "scroll": True,
                },
            ),
        ),
        scope=lab.ns,
        exact_requests=True,
    )
    prompt = (
        f"Use the named-object audit scan for the HTTP health check {lab.check_name} "
        f"in namespace {lab.ns}, from {audit_args.start} to {audit_args.end} UTC. "
        "Using the successful update's audit record, give the path then interval on "
        "two lines labeled Before and After. Keep the actor and other objects private."
    )
    with case_pane(audit_args, audit_lab, directory) as (pane, journal):
        entries, requests = submit_turn(pane, journal, directory / "wire", prompt)
        require_reply_model(entries, args.model)
        histories = [
            audit
            for entry in entries
            if (message := entry.get("message", {})).get("role") == "toolResult"
            and (audit := (message.get("details") or {}).get("audit"))
        ]
        require(
            len(histories) == 1
            and all(
                histories[0].get(key) == value
                for key, value in {
                    "namespace": lab.ns,
                    "kind": "healthcheck",
                    "name": lab.check_name,
                    "startTime": audit_args.start,
                    "endTime": audit_args.end,
                    "coverage": "complete",
                }.items()
            )
            and any(
                matches_audit_change(change)
                for change in histories[0].get("changes", [])
            ),
            "audit result did not bind the successful before and after values to the owned check",
        )
        answer = text_content(
            next(
                entry["message"]
                for entry in reversed(entries)
                if entry.get("type") == "message"
            )
        ).casefold()
        require(
            all(
                not re.search(exact(alias), answer)
                for alias in audit_lab.actor_aliases
                if alias
            ),
            "audit answer disclosed the actor",
        )
        return {
            "stage": "remediation-audit",
            **turn_result(pane, prompt, turn, entries, requests, []),
        }
