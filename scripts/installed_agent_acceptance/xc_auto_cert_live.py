"""Qualify installed HTTPS automatic certificate reporting in Herdr."""

# Journal and XC API records are dynamic JSON with externally specified statuses.
# ruff: noqa: ANN001, ANN204, PLR2004
from __future__ import annotations

import argparse
import hashlib
import json
import re
import secrets
import sys
import tempfile
import time
from pathlib import Path

from .common import AcceptanceError, require, text_content, write_json
from .xc_api_live import case_pane, check_cards, require_reply_model, submit_turn
from .xc_api_live_lab import Expected, UnavailableError
from .xc_mutation_live import (
    MutationLab,
    check_reply,
    check_wire_sequence,
    command,
    evidence_for_turn,
    fixture_marker,
    parse_arguments,
    xc_tool_calls,
)

CERTIFICATE = {
    "valid": ("Certificate valid", r"certificate.{0,90}(?:valid|issued|ready)"),
    "pending": ("Certificate pending", r"pending|provisioning|in progress|still being"),
    "attention": ("Certificate needs attention", r"attention|DNS|rate limit|error"),
    "unknown": ("Certificate unknown", r"unknown|unconfirmed|could not|did not report"),
}
WIRE = {
    "POST": [("GET", 404), ("POST", 200), ("GET", 200)],
    "GET": [("GET", 200)],
    "DELETE": [("GET", 200), ("DELETE", 200), ("GET", 404)],
}


class CertificateLab(MutationLab):
    """Use a new namespace with one owned load balancer and hostname."""

    healthcheck = None

    def __init__(self, args, zone):
        """Verify the selected primary zone before requesting a fixture."""
        self.model = args.model
        self.name = "xcsh-qa-lb-" + args.namespace.removeprefix("xcsh-qa-mut-")
        self.hostname = self.name + "." + zone
        self.zone_route = f"/api/config/dns/namespaces/system/dns_zones/{zone}"
        self.fixtures = [
            {
                "collection": "http_loadbalancers",
                "name": self.name,
                "methods": ["POST", "DELETE"],
                "domain": self.hostname,
            }
        ]
        self.uid = None
        super().__init__(args)
        zone_body, observed = self.get(self.zone_route)
        zone_spec = zone_body.get("spec", {})
        require(
            observed.status == 200
            and zone_body.get("metadata", {}).get("name") == zone
            and zone_spec.get("domain", "").rstrip(".") in ("", zone)
            and isinstance(zone_spec.get("primary"), dict),
            "the selected zone was not verified as the tenant's primary DNS zone",
        )

    @property
    def collection(self) -> str:
        """Return the scoped load-balancer collection."""
        return self.config + "http_loadbalancers"

    @property
    def target(self) -> str:
        """Return the exact fixture path used by the tool and the independent read."""
        return self.collection + "/" + self.name

    def allows_request(self, method, path) -> bool:
        """Allow the immutable zone observation and the owned namespace lifecycle."""
        return (method, path) == ("GET", self.zone_route) or super().allows_request(
            method, path
        )

    def observe(self) -> tuple[dict, Expected]:
        """Verify the stored fixture identity and extract the platform's states."""
        body, response = self.get(self.target)
        meta = body.get("metadata") or {}
        spec = body.get("spec") or {}
        get_spec = body.get("get_spec") or {}
        uid = (body.get("system_metadata") or {}).get("uid") or meta.get("uid")
        configured = (body.get("create_form") or {}).get("spec") or spec
        require(
            response.status == 200
            and meta.get("name") == self.name
            and meta.get("namespace") == self.ns
            and uid
            and self.uid in (None, uid)
            and configured.get("domains") == [self.hostname]
            and "https_auto_cert" in configured
            and not configured.get("default_route_pools"),
            "independent named read did not verify the owned automatic HTTPS fixture",
        )
        self.uid = uid
        states = {
            field: value
            for field, value in (
                ("spec.cert_state", spec.get("cert_state")),
                ("get_spec.cert_state", get_spec.get("cert_state")),
                *(
                    (f"{field}.auto_cert_state", value.get("auto_cert_state"))
                    for field, value in (
                        ("spec.auto_cert_info", spec.get("auto_cert_info") or {}),
                        (
                            "get_spec.auto_cert_info",
                            get_spec.get("auto_cert_info") or {},
                        ),
                        ("auto_cert_info", body.get("auto_cert_info") or {}),
                    )
                ),
            )
            if isinstance(value, str) and value
        }
        return states, response


def run_turn(lab, pane, journal, wire, prompt, *, method, rows) -> None:
    """Bind the model response, request sequence, certificate observation and cards."""
    start = time.monotonic()
    entries, requests = submit_turn(pane, journal, wire, prompt, journal_fallback=True)
    require_reply_model(entries, lab.model)
    records = [entry for entry in entries if entry.get("type") == "message"]
    messages = [entry["message"] for entry in records]
    require(
        messages[-1].get("stopReason") == "stop"
        and sum(message.get("role") == "user" for message in messages) == 1
        and not any(entry.get("type") == "context_change" for entry in entries),
        "the conversation did not settle in the verified context",
    )
    results = evidence_for_turn(messages, requests, method, lab.target)
    check_wire_sequence(requests, WIRE[method], len(rows) + 1)
    details = results[0]["details"]
    row = {
        "method": method,
        "modelMutationCalls": int(method != "GET"),
        "modelGets": int(method == "GET"),
        "startRecord": records[0]["id"],
        "completionRecord": records[-1]["id"],
        "turnSeconds": round(time.monotonic() - start, 2),
        "toolMilliseconds": details.get("durationMs"),
        "requests": [
            {key: entry[key] for key in ("method", "status", "requestId")}
            for entry in requests
        ],
    }
    rows.append(row)
    facts: tuple[str, ...]
    if method == "DELETE":
        require(
            lab.get(lab.target)[1].status == 404, "owned load balancer still exists"
        )
        label, facts = "Absence verified", (r"deleted|absence|gone",)
    else:
        label, facts = verify_certificate_turn(lab, method, details, messages, row)
    check_reply(pane, messages[-1], facts)
    row["renderedReply"] = text_content(messages[-1])
    check_cards(pane, results, set(), mutation_label=label)
    row.update(collapsedCard=True, expandedCard=True)


def verify_certificate_turn(
    lab, method, details, messages, row
) -> tuple[str, tuple[str, ...]]:
    """Confirm the reported certificate belongs to the independently read fixture."""
    certificate = details.get("certificateProvisioning")
    require(
        isinstance(certificate, dict), "tool omitted automatic certificate evidence"
    )
    states, independent = lab.observe()
    row["independentStatus"] = independent.status
    row["independentStates"] = states
    row["certificate"] = {
        key: certificate.get(key) for key in ("status", "observations", "reason")
    }
    require(
        certificate["uid"] == lab.uid
        and certificate["recheck"]["path"] == lab.target
        and certificate["recheck"]["expectedCertificateUid"] == lab.uid,
        "certificate evidence did not bind to the independently verified resource",
    )
    label, fact = CERTIFICATE[certificate["status"]]
    if method == "POST":
        require(
            details["mutationOutcome"]["outcome"] == "verified",
            "settings were unverified",
        )
        return "Settings verified · " + label, (r"created|configuration|saved", fact)
    require(
        xc_tool_calls(messages)[0]["arguments"].get("expectedCertificateUid")
        == lab.uid,
        "the follow-up did not bind the earlier resource UID",
    )
    return "Configuration read · " + label, (fact,)


def verify_issuance(lab, samples) -> bool:
    """Check configuration independently at one-minute intervals for ten minutes."""
    start = time.monotonic()
    for minute in range(11):
        time.sleep(max(0, start + minute * 60 - time.monotonic()))
        states, _ = lab.observe()
        samples.append({"minute": minute, "states": states})
        if set(states.values()) == {"CertificateValid"}:
            return True
    return False


def replay(args, zone, *, held_out, receipt) -> bool:
    """Run a natural create, conversational follow-up and scoped deletion."""
    lab = CertificateLab(args, zone)
    receipt.update(namespace=lab.ns, hostname=lab.hostname, turns=[], samples=[])
    try:
        lab.create_namespace()
        require(
            lab.get(lab.target)[1].status == 404, "load balancer was already present"
        )
        description = fixture_marker(lab.name)
        identity = f"{lab.name} in namespace {lab.ns}"
        create = (
            f"Set up {identity} on the public default VIP for {lab.hostname}. "
            "I need HTTPS with an automatic certificate and no origin pool."
            if not held_out
            else f"Bring up a disposable public HTTPS frontend for {lab.hostname}. "
            f"Name it {identity}, use the default public VIP and let XC handle the certificate. "
            "Leave the backend empty."
        )
        with tempfile.TemporaryDirectory(prefix="xcsh-auto-cert-live-") as temporary:
            root = Path(temporary).resolve()
            with case_pane(args, lab, root, journal_fallback=True) as (pane, journal):
                wire = root / "wire"
                run_turn(
                    lab,
                    pane,
                    journal,
                    wire,
                    f'{create} Set its description to "{description}".',
                    method="POST",
                    rows=receipt["turns"],
                )
                issued = None if held_out else verify_issuance(lab, receipt["samples"])
                follow_up = (
                    "Has XC finished issuing it yet?"
                    if held_out
                    else "Is the certificate ready now?"
                )
                run_turn(
                    lab,
                    pane,
                    journal,
                    wire,
                    follow_up,
                    method="GET",
                    rows=receipt["turns"],
                )
                run_turn(
                    lab,
                    pane,
                    journal,
                    wire,
                    f"Delete the disposable load balancer {identity}.",
                    method="DELETE",
                    rows=receipt["turns"],
                )
        receipt["issuanceConfirmed"] = issued
        return held_out or bool(issued)
    finally:
        receipt["cleanupConfirmed"] = lab.cleanup()


def main(argv=None) -> int:
    """Run both conversational cases using a verified installed executable."""
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--zone", required=True)
    options, remaining = parser.parse_known_args(sys.argv[1:] if argv is None else argv)
    if not re.fullmatch(r"(?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]+", options.zone):
        parser.error("supply an approved primary zone")
    args = parse_arguments(remaining)
    require(
        not args.declared_fixtures, "use the automatic certificate fixture provider"
    )
    receipt = {
        "owner": "xcsh #6402",
        "releaseCondition": "Remove after signed and official installed acceptance evidence is recorded",
        "sourceCommit": args.commit,
        "model": args.model,
        "cases": [],
    }
    try:
        with args.executable.open("rb") as artifact:
            receipt["sha256"] = hashlib.file_digest(artifact, "sha256").hexdigest()
        if args.release_version:
            require(
                command(args.executable, "--version").strip()
                == f"xcsh/{args.release_version.removeprefix('v')}",
                "installed release version mismatch",
            )
            receipt["release"] = args.release_version
        else:
            identity = json.loads(command(args.executable, "--prototype-identity"))
            require(
                identity.get("base_commit") == args.commit
                and identity.get("dirty") is False,
                "prototype source mismatch",
            )
            args.build = receipt["build"] = identity["build_id"]
        passed = True
        for held_out in (False, True):
            args.namespace = "xcsh-qa-mut-" + secrets.token_hex(6)
            case = {"heldOut": held_out, "cleanupConfirmed": False}
            receipt["cases"].append(case)
            passed = (
                replay(args, options.zone, held_out=held_out, receipt=case) and passed
            )
        receipt["outcome"] = "passed" if passed else "issuance-pending"
    except (AcceptanceError, OSError, ValueError, KeyError) as error:
        receipt["outcome"] = (
            "blocked" if isinstance(error, UnavailableError) else "failed"
        )
        receipt["failure"] = (
            str(error) if isinstance(error, AcceptanceError) else type(error).__name__
        )
    finally:
        write_json(args.receipt, receipt)
    return int(receipt["outcome"] != "passed")


if __name__ == "__main__":
    raise SystemExit(main())
