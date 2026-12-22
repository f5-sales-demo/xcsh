"""Verify two-administrator audit attribution in a loopback Herdr session."""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import tempfile
from http import HTTPStatus
from pathlib import Path
from types import SimpleNamespace

from .common import (
    CONTEXT_A,
    CONTEXT_IDS,
    AcceptanceError,
    require,
    text_content,
    write_json,
)
from .profiles import make_profile
from .scenarios import RunOptions
from .xc_api_live import (
    case_pane,
    herdr,
    read_entries,
    settled_entries,
    turn_result,
    wait,
)
from .xc_api_live_lab import (
    AuditActor,
    AuditAttributionTurn,
    Expected,
    command,
    exact,
    json_rows,
)
from .xc_audit_cases import (
    ALEX,
    MONITOR,
    NO_SECRETS,
    POOL,
    PRIYA,
    audit_case,
    path,
    resource,
    route,
)
from .xc_audit_fixture import AuditFixture

NAMESPACE = "shop"
START = "2026-12-20T14:00:00Z"
END = "2026-12-20T14:20:00Z"
ANCHOR_TIME = "2026-12-20T14:10:00Z"
RELATED_TIME = "2026-12-20T14:00:00Z"
MODEL = "litellm/gpt-6.2-sol"
PROMPT = (
    "For this synthetic lab, use 2026-12-20T15:00:00Z as the current time. "
    f"Who last successfully changed the {MONITOR[1]} health check in {NAMESPACE} from "
    f"{START} to {END}? Include every successful change by another administrator to "
    "a verified linked resource within that window. Give the recorded account labels "
    "and explain the evidence for the links. Use one structured latest-audit lookup "
    "and answer from that result."
)


def create_certificate(directory: Path) -> None:
    """Create trust for the loopback fixture for this invocation only."""
    openssl = shutil.which("openssl")
    require(openssl, "OpenSSL is required for the loopback certificate")
    result = subprocess.run(  # noqa: S603 - resolved OpenSSL and fixed arguments
        [
            str(openssl),
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(directory / "key.pem"),
            "-out",
            str(directory / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        capture_output=True,
        check=False,
        timeout=20,
    )
    require(
        result.returncode == 0, "loopback TLS fixture certificate generation failed"
    )


def mock_turn(fixture: AuditFixture) -> AuditAttributionTurn:
    """Bind the expected writes to the two independent fixture records."""
    filters = {
        "namespace": NAMESPACE,
        "start_time": START,
        "end_time": END,
        "query": "{}",
    }
    status, response = fixture.read_audit("context-a", NAMESPACE, route(), filters)
    require(
        status == HTTPStatus.OK,
        "fixture did not provide the independently scoped audit records",
    )
    rows = list(json_rows(response["logs"]))
    anchor = next(
        row
        for row in rows
        if row["object_name"] == MONITOR[1] and row["time"] == ANCHOR_TIME
    )
    related = next(
        row
        for row in rows
        if row["object_name"] == POOL[1] and row["time"] == RELATED_TIME
    )
    require(
        (anchor["user"], related["user"]) == (ALEX, PRIYA),
        "fixture actor identities changed",
    )
    return AuditAttributionTurn(
        (exact(MONITOR[1]), exact(POOL[1])),
        (Expected("POST", route(), 200, filters), Expected("GET", path(POOL), 200)),
        scope=NAMESPACE,
        audit_actors=(
            AuditActor.from_row(anchor),
            AuditActor.from_row(related, "otherActors"),
        ),
    )


def check_links(
    entries: list[dict], turn: AuditAttributionTurn, wire: list[dict]
) -> None:
    """Verify the recorded relationship, attribution, and exclusion in the observed result."""
    messages = [entry["message"] for entry in entries if entry.get("type") == "message"]
    api_results = [
        message
        for message in messages
        if message.get("role") == "toolResult" and message.get("toolName") == "xcsh_api"
    ]
    require(len(api_results) == 1, "mock must use one structured XC audit result")
    answer = text_content(messages[-1]).casefold()
    require(
        "other-admin-hc" not in answer,
        "unlinked administrator activity entered the answer",
    )
    require(
        all(value not in json.dumps(messages) for value in NO_SECRETS),
        "private fixture values entered the transcript",
    )
    for message in api_results:
        audit = (message.get("details") or {}).get("audit") or {}
        if audit.get("mode") != "latest" or audit.get("coverage") != "complete":
            continue
        last = audit.get("changes", [])
        anchor, related = turn.audit_actors
        if [change.get("reference") for change in last] != [anchor.reference]:
            continue
        for nearby in audit.get("nearby", []):
            if nearby.get("anchor") != anchor.reference:
                continue
            changes = nearby.get("otherActors", [])
            require(
                all(
                    change.get("resource", {}).get("name") != "other-admin-hc"
                    for change in changes
                ),
                "unlinked administrator activity entered the related-resource section",
            )
            if any(
                change.get("reference") == related.reference for change in changes
            ) and any(
                link_proven(link, related, wire)
                for link in nearby.get("relationships", {}).get("links", [])
            ):
                return
    require(
        False,
        "latest audit did not bind the second administrator to the verified pool link",
    )


def link_proven(link: dict, related: AuditActor, wire: list[dict]) -> bool:
    """Match the relationship to a historical record or a current scoped GET."""
    if (link.get("via"), link.get("resource")) != (resource(MONITOR), resource(POOL)):
        return False
    if link.get("evidence") == "recorded configuration":
        return link.get("event") == related.reference
    return link.get("evidence") == "current configuration" and any(
        Expected("GET", path(POOL), 200).matches(entry)
        and entry.get("requestId") == link.get("requestId")
        for entry in wire
        if not entry.get("blocked")
    )


def replay(
    args: argparse.Namespace, fixture: AuditFixture, root: Path, tls: Path
) -> dict:
    """Submit the mock prompt in a fresh Herdr journal with the real dispatch guard."""
    _, _, environment, _ = make_profile(
        root, fixture, args.executable, "deterministic", tls, None
    )
    environment.pop("ANTHROPIC_API_KEY")
    binding = SimpleNamespace(
        origin=fixture.urls["context-a"],
        profile_id=CONTEXT_IDS["context-a"],
        ns=NAMESPACE,
        auth="APIToken " + fixture.state.tokens["context-a"],
    )
    turn = mock_turn(fixture)
    with case_pane(args, binding, root, profile_environment=environment) as (
        pane,
        journal,
    ):
        journal_start = len(read_entries(journal))
        wire_start = len(read_entries(root / "wire"))
        herdr("pane", "run", pane, PROMPT)
        entries = wait(
            lambda: settled_entries(pane, journal, journal_start, PROMPT),
            150,
            "fresh mock turn did not settle",
        )
        wire = read_entries(root / "wire")[wire_start:]
        check_links(entries, turn, wire)
        return turn_result(pane, PROMPT, turn, entries, wire, [])


def main() -> int:
    """Run only on the managed MacBook and retain a sanitized synthetic receipt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    args = parser.parse_args()
    if platform.system() != "Darwin" or os.environ.get("HERDR_ENV") != "1":
        parser.error("run this LiteLLM replay in a managed MacBook Herdr pane")
    args.executable = args.executable.resolve(strict=True)
    args.model = MODEL
    args.context = CONTEXT_A
    os.umask(0o077)
    receipt = {
        "transport": "loopback",
        "model": MODEL,
        "sourceCommit": args.commit,
        "case": "related-administrator",
    }
    try:
        identity = json.loads(command(args.executable, "--prototype-identity"))
        require(
            identity.get("base_commit") == args.commit
            and identity.get("dirty") is False,
            "prototype source changed",
        )
        args.build = receipt["build"] = identity["build_id"]
        with tempfile.TemporaryDirectory(prefix="xcsh-audit-mock-") as directory:
            root = Path(directory).resolve()
            tls = root / "tls"
            tls.mkdir()
            create_certificate(tls)
            options = RunOptions(
                args.executable,
                root,
                "deterministic",
                {},
                tls,
                None,
                shared_profiles=True,
            )
            fixture = AuditFixture(root, options, audit_case("audit-01"))
            try:
                receipt["turn"] = replay(args, fixture, root, tls)
                receipt["result"] = "passed"
            finally:
                fixture.close()
    except (AcceptanceError, OSError, ValueError, KeyError) as error:
        receipt.update(result="failed", reason=str(error))
    write_json(args.receipt, receipt)
    print(json.dumps(receipt))
    return 0 if receipt["result"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
