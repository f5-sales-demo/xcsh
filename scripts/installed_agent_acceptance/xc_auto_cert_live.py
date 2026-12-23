"""Qualify installed HTTPS automatic certificate reporting in Herdr."""

# Journal and XC API records are dynamic JSON with externally specified statuses.
# ruff: noqa: ANN001, ANN204, PLR2004
from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import re
import secrets
import socket
import ssl
import sys
import tempfile
import time
from pathlib import Path

from .common import AcceptanceError, Json, require, text_content, write_json
from .xc_api_live import (
    case_pane,
    check_cards,
    compact,
    herdr,
    read_entries,
    require_reply_model,
    screen,
    submit_turn,
    wait,
)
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
    tools = "xcsh_api,domain_challenge_pending"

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
    certificate_calls = [
        part
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall"
        and part.get("name") == "domain_challenge_pending"
    ]
    row = {
        "method": method,
        "modelMutationCalls": len(xc_tool_calls(messages)),
        "certificateCalls": [call["arguments"]["action"] for call in certificate_calls],
        "startRecord": records[0]["id"],
        "completionRecord": records[-1]["id"],
        "turnSeconds": round(time.monotonic() - start, 2),
    }
    rows.append(row)
    if method == "GET":
        inspect_readiness(lab, messages, requests, certificate_calls, rows, row)
        check_reply(
            pane,
            messages[-1],
            (r"certificate|issuance|TLS|pending|ready",),
        )
    else:
        if method == "POST":
            requests = inspect_created_job(
                lab, messages, requests, certificate_calls, row
            )
        else:
            require(not certificate_calls, "teardown invoked certificate verification")
        results = evidence_for_turn(messages, requests, method, lab.target)
        check_wire_sequence(requests, WIRE[method], len(rows))
        facts: tuple[str, ...]
        if method == "DELETE":
            require(
                lab.get(lab.target)[1].status == 404, "owned load balancer still exists"
            )
            label, facts = "Absence verified", (r"deleted|absence|gone",)
        else:
            label, facts = verify_certificate_turn(lab, results[0]["details"], row)
        check_reply(pane, messages[-1], facts)
        if row.get("jobId"):
            check_create_cards(pane, results[0]["details"], label, row)
        else:
            check_cards(pane, results, set(), mutation_label=label)
            row.update(collapsedCard=True, expandedCard=True)
    row["requests"] = [
        {key: entry[key] for key in ("method", "status", "requestId")}
        for entry in requests
    ]
    row["renderedReply"] = text_content(messages[-1])


def inspect_readiness(lab, messages, requests, calls, rows, row) -> None:
    """Verify that follow-up only observes the existing job or makes one named read."""
    row["readinessApiMethods"] = [
        call["arguments"].get("method") for call in xc_tool_calls(messages)
    ]
    row["readinessWire"] = [
        {
            "method": request.get("method"),
            "status": request.get("status"),
            "named": request.get("path") == lab.target,
            "blocked": bool(request.get("blocked")),
        }
        for request in requests
    ]
    require(
        all(
            request["blocked"] or (request["method"] == "GET" and request["named"])
            for request in row["readinessWire"]
        ),
        "readiness follow-up attempted another mutation or named resource",
    )
    expected = rows[0].get("jobId")
    results = {
        message["toolCallId"]: message.get("details") or {}
        for message in messages
        if message.get("toolName") == "domain_challenge_pending"
    }
    row["certificateChecks"] = [
        {
            "action": call["arguments"]["action"],
            "summary": details.get("summary"),
            "sameJob": bool(expected and details.get("jobId") == expected),
            "namedObservation": bool(
                details.get("certificate") and not details.get("jobId")
            ),
        }
        for call in calls
        if (details := results.get(call["id"])) is not None
    ]
    row["readinessChecked"] = (
        not row["readinessApiMethods"]
        and all(
            call["arguments"].get("action") in ("status", "check") for call in calls
        )
        and sum(check["namedObservation"] for check in row["certificateChecks"]) <= 1
        and any(
            check["sameJob"] or check["namedObservation"]
            for check in row["certificateChecks"]
        )
    )


def check_create_cards(pane, details, label, row) -> None:
    """Inspect both cards from the same completed create turn."""
    collapsed = compact(screen(pane))
    row["collapsedCard"] = (
        compact(label) in collapsed and "certificate verification started" in collapsed
    )
    expected = [
        "Before",
        "Write",
        "After",
        "Automatic certificate",
        row["jobId"],
        *(
            observation["field"]
            for observation in details["certificateProvisioning"]["observations"]
        ),
    ]
    try:
        herdr("pane", "send-keys", pane, "ctrl+o")
        job_card = wait(
            lambda: text if "Hide details" in (text := screen(pane)) else None,
            5,
            "certificate job card did not expand",
        )
        herdr("pane", "send-keys", pane, "enter")
        herdr("pane", "send-keys", pane, "up")
        herdr("pane", "send-keys", pane, "enter")
        opened = wait(
            lambda: text if "Hide details" in (text := screen(pane)) else None,
            5,
            "certificate create card did not expand",
        )
        seen = job_card + "\n" + opened
        for _ in range(8):
            if all(compact(value) in compact(seen) for value in expected):
                break
            herdr("pane", "send-keys", pane, "pagedown")
            try:
                current = wait(
                    lambda previous=opened: (
                        text if (text := screen(pane)) != previous else None
                    ),
                    1,
                    "certificate create card paging did not advance",
                )
            except AcceptanceError:
                break
            seen += "\n" + current
            opened = current
        row["missingCardEvidence"] = [
            value for value in expected if compact(value) not in compact(seen)
        ]
        row["expandedCard"] = not row["missingCardEvidence"]
        herdr("pane", "send-keys", pane, "enter")
    except AcceptanceError as error:
        row["expandedCard"] = False
        row["cardFailure"] = str(error)
    finally:
        herdr("pane", "send-keys", pane, "esc")


def inspect_created_job(lab, messages, requests, certificate_calls, row) -> list[Json]:
    """Bind the sole certificate start to the verified create handoff and wire sequence."""
    api_result = next(
        message for message in messages if message.get("toolName") == "xcsh_api"
    )
    handoff = api_result["details"]["certificateProvisioning"].get("handoff")
    if handoff:
        require(len(certificate_calls) == 1, "expected exactly one certificate start")
        arguments = certificate_calls[0]["arguments"]
        by_handoff = arguments.get("handoffId") == handoff["id"]
        by_name = (
            not arguments.get("handoffId")
            and arguments.get("namespace") == lab.ns
            and arguments.get("name") == lab.name
        )
        row["certificateStartBinding"] = (
            "handoff" if by_handoff else "named" if by_name else "unresolved"
        )
        row["certificateStartFields"] = sorted(arguments)
        require(
            arguments.get("action") == "start" and (by_handoff or by_name),
            "certificate start did not bind the verified load balancer",
        )
        job_result = next(
            message
            for message in messages
            if message.get("toolCallId") == certificate_calls[0]["id"]
        )
        job_details = job_result.get("details") or {}
        row["certificateStartResult"] = {
            "summary": job_details.get("summary"),
            "isError": job_result.get("isError"),
            "hasJobId": bool(job_details.get("jobId")),
        }
        job_id = job_details.get("jobId")
        require(
            not job_result.get("isError") and job_id,
            "certificate start returned no job ID",
        )
        row["jobId"] = job_id
        row["jobBudgetSeconds"] = arguments.get("maxMinutes", 10) * 60
        mutation = api_result["details"]["mutationOutcome"]
        last = mutation["verification"]["requests"][-1]["requestId"]
        cutoff = next(
            index + 1
            for index, request in enumerate(requests)
            if request["requestId"] == last
        )
        extra = requests[cutoff:]
        require(
            len(extra) <= 1
            and all(
                item["method"] == "GET"
                and item["path"] == lab.target
                and item["status"] == 200
                for item in extra
            ),
            "unexpected transport after the create readback",
        )
        requests = requests[:cutoff]
    else:
        require(not certificate_calls, "create without handoff started a job")
    return requests


def verify_certificate_turn(lab, details, row) -> tuple[str, tuple[str, ...]]:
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
    require(
        details["mutationOutcome"]["outcome"] == "verified", "settings were unverified"
    )
    return "Settings verified · " + label, (r"created|configuration|saved", fact)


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


def verify_public_tls(hostname) -> dict:
    """Verify SNI, hostname, trust chain and validity from an independent TLS client."""
    try:
        addresses = list(
            dict.fromkeys(
                str(address[4][0])
                for address in socket.getaddrinfo(
                    hostname, 443, type=socket.SOCK_STREAM
                )
                if ipaddress.ip_address(address[4][0]).is_global
            )
        )
    except OSError as error:
        return {"status": "unavailable", "error": type(error).__name__}
    if not addresses:
        return {"status": "unavailable"}
    rows = []
    for address in addresses[:4]:
        try:
            with (
                socket.create_connection((address, 443), timeout=5) as transport,
                ssl.create_default_context().wrap_socket(
                    transport, server_hostname=hostname
                ) as connection,
            ):
                certificate = connection.getpeercert()
                expiry = certificate.get("notAfter") if certificate else None
                if not isinstance(expiry, str):
                    rows.append(
                        {"status": "failed", "error": "peer expiry unavailable"}
                    )
                    continue
                rows.append({"status": "verified", "expires": expiry})
        except OSError as error:
            rows.append({"status": "failed", "error": type(error).__name__})
    verified = sum(row["status"] == "verified" for row in rows)
    status = (
        "verified"
        if verified == len(addresses)
        else "partial"
        if verified
        else "failed"
    )
    return {"status": status, "observations": rows}


def verify_issued_job(hostname, journal, started, start_observed, receipt) -> bool:
    """Observe the matching job through its deadline and verify TLS independently."""
    job_id = started.get("jobId")
    require(job_id, "no certificate job was started for the issued fixture")
    remaining = max(
        1, start_observed + started["jobBudgetSeconds"] + 30 - time.monotonic()
    )
    completion = wait(
        lambda: next(
            (
                entry
                for entry in read_entries(journal)
                if entry.get("customType") == "async-result"
                and (entry.get("details") or {}).get("jobId") == job_id
            ),
            None,
        ),
        remaining,
        "certificate job completion was not journaled by its deadline",
    )
    result = completion["details"]["certificate"]
    tls = result.get("tls") or []
    receipt["jobCompletion"] = {
        "jobId": job_id,
        "attempts": result["attempts"],
        "status": result["status"],
        "tls": tls,
        "tlsHistory": result.get("tlsHistory", []),
    }
    receipt["publicTls"] = verify_public_tls(hostname)
    require(result["status"] == "valid", "job did not establish XC issuance")
    return bool(
        tls
        and all(row["host"] == hostname and row["status"] == "verified" for row in tls)
        and receipt["publicTls"]["status"] == "verified"
    )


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
                start_observed = time.monotonic()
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
                issued = None if held_out else verify_issuance(lab, receipt["samples"])
                receipt["issuanceConfirmed"] = issued
                tls_verified = issued and verify_issued_job(
                    lab.hostname, journal, receipt["turns"][0], start_observed, receipt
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
        create = receipt["turns"][0]
        cards = create.get("collapsedCard") and create.get("expandedCard")
        readiness = receipt["turns"][1].get("readinessChecked")
        return bool(cards and readiness and (held_out or tls_verified))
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
        if passed:
            receipt["outcome"] = "passed"
        elif receipt["cases"][0]["issuanceConfirmed"]:
            receipt["outcome"] = "public-tls-unverified"
        else:
            receipt["outcome"] = "issuance-pending"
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
