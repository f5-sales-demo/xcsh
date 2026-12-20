# ruff: noqa: EM101, EM102, PLR2004, T201, TRY003
"""Verify WAF requests, structured results, and rendered cards in a disposable Herdr pane."""

from __future__ import annotations

import argparse
import copy
import itertools
import json
import os
import re
import shlex
import tempfile
import threading
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, cast
from urllib.parse import urlsplit

from ai_assistant_herdr import (
    FixtureHandler,
    FixtureServer,
    executable_version,
    herdr,
    pane_shows,
    visible_text,
    wait_for,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

MATRIX = Path(__file__).resolve().parents[1] / "test/fixtures/waf-intents.json"
VERDICTS = MATRIX.with_name("waf-verdicts.json")
NAMESPACE = "example-lab"
CONFIG = f"/api/config/namespaces/{NAMESPACE}"
APP = "webapp-api-protection"
SIGNATURE = "200000001"
PHP_CVES = ("CVE-2026-109618", "CVE-2026-109619")
SEED = f"Does {APP} block {SIGNATURE}?"
TIERS = ("high", "medium", "low")
ACTIONS = ("SIG_BLOCK", "SIG_REPORT", "SIG_IGNORE")


class WafServer(FixtureServer):
    """Keep state and the independent read log for the active fixture step."""

    actions = ACTIONS
    mode = "blocking"
    policy = "fixture-policy"
    cdn_application = "fixture-cdn"

    def __init__(self, root: Path) -> None:
        """Initialize the HTTPS fixture and its request log."""
        super().__init__(root, WafHandler)
        self.reads: list[tuple[str, str]] = []
        self.verdict_responses: dict[str, dict | None] | None = None
        self.event_case = "block"

    def payload(self, path: str) -> dict | None:
        """Return a configuration, catalog, or status response for the synthetic tenant."""
        item = {"name": APP, "namespace": NAMESPACE}
        inventory: dict[str, dict] = {
            "/api/config/namespaces": {
                "items": [{"name": NAMESPACE, "metadata": {"name": NAMESPACE}}]
            },
            f"{CONFIG}/http_loadbalancers": {
                "items": [item, {**item, "name": "la" + "od-balancer"}]
            },
            f"{CONFIG}/cdn_loadbalancers": {
                "items": [{**item, "name": self.cdn_application}]
            },
            f"{CONFIG}/virtual_hosts": {
                "items": [
                    {
                        "name": "fixture-host",
                        "namespace": NAMESPACE,
                        "owner_view": {**item, "kind": "http_loadbalancer"},
                    }
                ]
            },
        }
        if path.rstrip("/") in inventory:
            return inventory[path.rstrip("/")]
        if path == "/api/waf/attack-signatures":
            cves = (*PHP_CVES, "CVE-2021-44228", "CVE-2021-41773", "CVE-2021-42013")
            return {
                "version": "fixture",
                "attack_signatures": [
                    {
                        "id": str(int(SIGNATURE) + index),
                        "name": f"Fixture signature {index + 1}",
                        "accuracy": TIERS[index % 3].title(),
                        "attack_type": "SQL Injection",
                        "references": [cve],
                    }
                    for index, cve in enumerate(cves)
                ],
            }
        if path == f"{CONFIG}/app_firewalls/{self.policy}":
            return {
                "spec": {
                    self.mode: {},
                    "detection_settings": {
                        "disable_staging": {},
                        "disable_suppression": {},
                        "signature_selection_setting": {
                            "signature_settings_by_accuracy": {
                                f"{tier}_accuracy_action": action
                                for tier, action in zip(
                                    TIERS, self.actions, strict=True
                                )
                            },
                        },
                    },
                }
            }
        if path.startswith(
            (f"{CONFIG}/http_loadbalancers/", f"{CONFIG}/cdn_loadbalancers/")
        ):
            return {
                "spec": {
                    "app_firewall": {"name": self.policy},
                    "routes": [
                        {
                            "simple_route": {
                                "path": {"prefix": "/api"},
                                "advanced_options": {"disable_waf": {}},
                            }
                        }
                    ],
                }
            }
        return None


class WafHandler(FixtureHandler):
    """Serve only the fixture routes and their recorded read shapes."""

    def do_GET(self) -> None:  # noqa: N802  # pylint: disable=invalid-name
        """Record and respond to a configuration or catalog read."""
        server = cast("WafServer", self.server)
        path = urlsplit(self.path).path
        with server.lock:
            if server.verdict_responses is None:
                payload = server.payload(path)
            else:
                path = self.path
                payload = server.verdict_responses.get(path)
            server.reads.append(("GET", path))
        self.reply(
            200 if payload is not None else 404, json.dumps(payload or {}).encode()
        )

    def do_POST(self) -> None:  # noqa: N802  # pylint: disable=invalid-name
        """Return a single exact synthetic event to the event reader."""
        server = cast("WafServer", self.server)
        if server.verdict_responses is not None and self.path.endswith(
            "/staged_signatures"
        ):
            self.reply_verdict_stage(server)
            return
        matrix = json.loads(MATRIX.read_text(encoding="utf-8"))
        evidence = next(
            args["evidence"] for _, args in matrix if args and "evidence" in args
        )
        path = f"/api/data/namespaces/{NAMESPACE}/app_security/events"
        length = int(self.headers.get("Content-Length", 0))
        if self.path != path or not 0 < length < 65536:
            self.reply(404, b"{}")
            return
        body = json.loads(self.rfile.read(length))
        with server.lock:
            server.reads.append(("POST", self.path))
        if (
            body.get("namespace") != NAMESPACE
            or body.get("start_time") != evidence["start"]
            or body.get("end_time") != evidence["end"]
            or evidence["requestId"] not in body.get("query", "")
        ):
            self.reply(400, b"{}")
            return
        event = {
            "namespace": NAMESPACE,
            "time": "2026-01-01T00:05:00Z",
            "req_id": evidence["requestId"],
            "vh_name": "fixture-host",
            "sec_event_type": "waf_sec_event",
            "action": "block",
            "authority": "example.test",
            "method": "GET",
            "req_path": "/fixture",
            "site": "edge-a",
            "signatures": [{"id": SIGNATURE}],
        }
        self.reply(200, json.dumps(event_page(event, server.event_case)).encode())

    def reply_verdict_stage(self, server: WafServer) -> None:
        """Serve the documented staging read only with the expected scoped body."""
        length = int(self.headers.get("Content-Length", 0))
        if not 0 < length < 65536:
            self.reply(400, b"{}")
            return
        body = json.loads(self.rfile.read(length))
        with server.lock:
            server.reads.append(("POST", self.path))
            payload = (server.verdict_responses or {}).get(self.path)
        if body != {"namespace": NAMESPACE, "vh_name": "fixture-host"}:
            self.reply(400, b"{}")
            return
        self.reply(
            200 if payload is not None else 404, json.dumps(payload or {}).encode()
        )


def event_page(event: dict, case: str) -> dict:
    """Model exact, adjacent and corrupt event results independently of the verifier."""
    events: list[dict | None] = [event]
    total: int | str = 1
    if case == "report":
        event.update(action="report", recommended_action="block")
    elif case == "different-request":
        event["req_id"] = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    elif case == "malformed-peer":
        events.append(None)
        total = 2
    elif case == "wrong-count":
        total = 0
    elif case == "invalid-count":
        total = "unknown"
    elif case == "missing-site":
        event.pop("site")
    return {"events": events, "total_hits": total}


def reports(root: Path) -> dict[str, dict]:
    """Collect committed WAF journal entries by ID from the isolated profile."""
    results = {}
    for journal in root.rglob("*.jsonl"):
        for line in journal.read_text(encoding="utf-8").splitlines():
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("customType") == "WAF signatures":
                results[entry["id"]] = entry
    return results


def includes(actual: dict, expected: dict) -> bool:
    """Match the expected request fields without depending on optional defaults."""
    return all(
        includes(actual.get(key, {}), value)
        if isinstance(value, dict)
        else actual.get(key) == value
        for key, value in expected.items()
    )


def rendered(pane: str) -> str:
    """Read rendered scrollback so a tall WAF card can be verified as a unit."""
    raw = herdr(
        "pane",
        "read",
        pane,
        "--source",
        "recent-unwrapped",
        "--lines",
        "180",
        "--format",
        "text",
        "--raw",
    )
    return re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]", "", raw)


class InconclusiveEvidenceError(Exception):
    """A comparable result for a submitted prompt could not be captured."""


def wait_for_evidence(
    check: Callable[[], bool], seconds: int, description: str
) -> None:
    """Distinguish missing capture from a result that contradicts the fixture."""
    try:
        wait_for(check, seconds, description)
    except AssertionError as error:
        raise InconclusiveEvidenceError(description) from error


def reply(
    pane: str,
    root: Path,
    prompt: str,
    expected: dict,
    *,
    required: tuple[str, ...] = (),
    display: tuple[str, ...] = (),
    verify: Callable[[dict], None] | None = None,
) -> dict:
    """Require one new assessment and a matching visible card."""
    old_entries = reports(root)
    old_view = rendered(pane)
    herdr("pane", "send-text", pane, prompt)
    herdr("pane", "send-keys", pane, "enter")
    wait_for_evidence(
        lambda: bool(reports(root).keys() - old_entries.keys()),
        65,
        "no new WAF assessment",
    )
    entries = reports(root)
    fresh = entries.keys() - old_entries.keys()
    if len(fresh) != 1:
        raise AssertionError("expected exactly one fresh WAF assessment")
    report = entries[fresh.pop()]["details"]
    submission = report.get("submission", {})
    previous_ids = {
        entry.get("details", {}).get("submission", {}).get("id")
        for entry in old_entries.values()
    }
    if (
        not submission.get("id")
        or submission["id"] in previous_ids
        or not includes(submission.get("request", {}), expected)
    ):
        raise AssertionError(
            "journal submission does not match the expected WAF request"
        )
    if verify:
        verify(report)
    semantic = json.dumps(report, ensure_ascii=False)
    if any(value not in semantic for value in required):
        raise AssertionError(f"structured assessment missing {required!r}")

    def matches_rendered() -> bool:
        view = rendered(pane)
        before, marker, card = view.rpartition("WAF signatures")
        if not marker or (before, marker, card) == old_view.rpartition(
            "WAF signatures"
        ):
            return False
        visible = visible_text(card.replace("│", " "))
        displayed = display or (visible_text(report["summary"]), *required)
        return all(value in visible for value in displayed)

    wait_for_evidence(matches_rendered, 10, "matching WAF card is absent or clipped")
    return report


def check_case(
    pane: str, root: Path, server: WafServer, prompt: str, expected: dict
) -> None:
    """Bind the natural-language turn and verify its independent read constraints."""
    with server.lock:
        server.cdn_application = "fixture-cdn"
    if expected.get("previous"):
        if expected.get("query") in {"2.4.49", "2.4.50"}:
            seed = f"Compare WAF coverage on {APP} for the Apache HTTP Server 2.4.49 and 2.4.50 path-traversal CVEs."
            reply(pane, root, seed, {"application": APP, "coverage": True})
        else:
            reply(pane, root, SEED, {"application": APP, "query": SIGNATURE})
    with server.lock:
        server.cdn_application = (
            APP
            if expected.get("application") == APP and expected.get("scope") == "cdn"
            else "fixture-cdn"
        )
        read_start = len(server.reads)
    facts: tuple[str, ...] = ()
    display: tuple[str, ...] = ()
    if (
        expected.get("applicationRequired")
        and not expected.get("application")
        and not expected.get("previous")
    ):
        facts = ("Which application",)
    elif expected.get("query", "").lower() == "php2shell":
        facts = PHP_CVES
    elif expected.get("operation") == "policy" and not expected.get("defaultPolicy"):
        facts = (server.policy, server.mode.title())
    elif expected.get("evidence"):
        facts = ("Blocking verified", SIGNATURE)
        display = ("Exact security event observed", "Actual action: block", SIGNATURE)
    elif expected.get("observed"):
        facts = (
            "exact F5 request UUID",
            "UTC start and end",
            "matching security event",
        )
    report = reply(pane, root, prompt, expected, required=facts, display=display)
    if expected.get("evidence") and report["evidence"]["event"]["action"] != "block":
        raise AssertionError("the exact event reported an unexpected action")
    with server.lock:
        fresh_reads = server.reads[read_start:]
    no_tenant_reads = expected.get("publicOnly") or (
        expected.get("operation") == "policy" and expected.get("defaultPolicy")
    )
    if no_tenant_reads and fresh_reads:
        raise AssertionError("public or documented default question read the tenant")
    if (
        expected.get("application") == APP
        and expected.get("coverage")
        and not any(
            row.get("name") == APP
            for row in (report.get("coverage") or {}).get("rows", [])
        )
    ):
        raise AssertionError("named coverage did not resolve the expected application")


def start_fixture(pane: str, executable: Path, root: Path, fixture: WafServer) -> None:
    """Bind the disposable TUI to the loopback fixture and its own journal."""
    environment = {
        "PATH": os.environ["PATH"],
        "TERM": "xterm-256color",
        "PI_CODING_AGENT_DIR": str(root / "agent"),
        **{
            f"XDG_{kind.upper()}_HOME": str(root / kind)
            for kind in ("config", "cache", "data", "state")
        },
        "NODE_EXTRA_CA_CERTS": str(fixture.trust),
        "XCSH_API_URL": fixture.url,
        "XCSH_API_TOKEN": "fixture-only",
        "XCSH_NAMESPACE": NAMESPACE,
    }
    command = [
        "env",
        "-i",
        *(f"{key}={value}" for key, value in environment.items()),
        str(executable),
        f"--session-dir={root / 'sessions'}",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-memories",
    ]
    herdr("pane", "run", pane, shlex.join(command))


@contextmanager
def fixture_pane(
    executable: Path, root: Path, server: WafServer, ready: str, *, ratio: str = "0.24"
) -> Iterator[tuple[str, Path]]:
    """Provide an isolated pane and journal for a single prompt sequence."""
    with tempfile.TemporaryDirectory(prefix="case-", dir=root) as directory:
        case_root = Path(directory)
        pane = json.loads(
            herdr(
                "pane",
                "split",
                "--current",
                "--direction",
                "right",
                "--ratio",
                ratio,
                "--cwd",
                directory,
                "--no-focus",
                "--env",
                f"ZDOTDIR={root}",
            )
        )["result"]["pane"]["pane_id"]
        try:
            wait_for(
                lambda: pane_shows(pane, ready),
                20,
                "fixture shell did not become ready",
            )
            start_fixture(pane, executable, case_root, server)
            wait_for(
                lambda: any(
                    pane_shows(pane, marker)
                    for marker in ("Choose a model", "Connect a model provider", "idle")
                ),
                20,
                "xcsh did not reach the editor",
            )
            yield pane, case_root
        finally:
            herdr("pane", "close", pane)


def verify_verdict(report: dict, expected: dict) -> None:
    """Compare scope, action and effective verdict with independent fixture facts."""
    coverage = report.get("coverage") or {}
    rows = coverage.get("rows", [])
    if [(row["kind"], row["name"]) for row in rows] != [("http_loadbalancers", APP)]:
        raise AssertionError("incorrect application scope")
    if (coverage.get("scope") or {}).get("namespace") != NAMESPACE:
        raise AssertionError("incorrect namespace")
    row = rows[0]
    routes = row.get("routes", [])
    if [route["route"] for route in routes] != ["Default"]:
        raise AssertionError("incorrect route scope")
    signatures = routes[0]["signatures"]
    if len(signatures) != 1:
        raise AssertionError("incorrect signature count")
    signature = signatures[0]
    expected_fields = {
        "signatureId": SIGNATURE,
        "accuracy": "High",
        **{
            key: expected[key]
            for key in (
                "configuredAction",
                "status",
                "effectiveStatus",
                "verifiedSites",
            )
        },
    }
    found = {
        "signatureId": signature["signature"]["id"],
        "accuracy": signature["signature"]["accuracy"],
        "configuredAction": signature["action"],
        "status": signature["status"],
        "effectiveStatus": signature.get("effectiveStatus"),
        "verifiedSites": row.get("verifiedSites"),
    }
    if expected["reason"]:
        expected_fields["reason"] = expected["reason"]
        found["reason"] = signature.get("deploymentGap") or signature["reason"]
    wrong = {
        key: value for key, value in found.items() if value != expected_fields[key]
    }
    if wrong:
        raise AssertionError(f"unexpected verdict facts: {wrong}")


def verdict_case(
    pane: str, root: Path, server: WafServer, fixture: dict, case: dict
) -> None:
    """Require the expected facts from the journal, card and synthetic reads."""
    expected = case["expected"]
    with server.lock:
        server.reads.clear()
    description = f"High accuracy · configured {expected['configuredAction']} · {expected['status']}"
    displayed = [f"{APP} · http_loadbalancers", SIGNATURE, description]
    if expected["reason"]:
        displayed.append(expected["reason"])
    if expected["status"] != expected["effectiveStatus"]:
        displayed.append(f"Effective {expected['effectiveStatus']}")
    reply(
        pane,
        root,
        fixture["prompt"],
        {"application": APP, "query": SIGNATURE, "scope": "http", "coverage": True},
        display=tuple(displayed),
        verify=lambda report: verify_verdict(report, expected),
    )
    with server.lock:
        forbidden = {path for _, path in server.reads}.intersection(
            expected["forbiddenReads"]
        )
    if forbidden:
        raise AssertionError(
            f"Read outside the verified evidence set: {sorted(forbidden)}"
        )


def verify_event(report: dict, state: str, action: str | None) -> None:
    """A block requires a complete response and an actual matching WAF block."""
    evidence = report.get("evidence") or {}
    event = evidence.get("event") or {}
    expected = (NAMESPACE, APP, state, action, action == "block")
    observed = (
        evidence.get("namespace"),
        evidence.get("application"),
        evidence.get("status"),
        event.get("action"),
        report["summary"].startswith("Blocking verified"),
    )
    if observed != expected:
        raise AssertionError(f"unexpected scoped event result: {observed}")


def qualify_event(
    pane: str, root: Path, prompt: str, expected: dict, state: str, action: str | None
) -> None:
    """Compare exact request evidence and visible verdict against the fixture."""
    displayed: tuple[str, ...]
    if action:
        displayed = (
            "Exact security event observed",
            f"Actual action: {action}",
            SIGNATURE,
        )
    else:
        displayed = (
            "Matching security event missing"
            if state == "missing"
            else "Security-event evidence unavailable",
        )
    reply(
        pane,
        root,
        prompt,
        expected,
        display=displayed,
        verify=lambda report: verify_event(report, state, action),
    )


def verify_protection(report: dict, expected: str) -> None:
    """Require a scoped explanation and specific remediation for a qualified No."""
    qualification = report.get("qualification") or {}
    if qualification.get("verdict") != expected:
        raise AssertionError(f"unexpected protection verdict: {qualification}")
    if expected == "failed":
        if not qualification.get("reason") or qualification.get("traffic"):
            raise AssertionError(
                "unqualified verdict did not identify the evidence gap"
            )
        return
    expected_action = "block" if expected == "yes" else "report"
    if (
        not qualification.get("scope", "").endswith("Default · edge-a")
        or not qualification.get("traffic", "").endswith(
            f"actual WAF action {expected_action}"
        )
        or not qualification.get("configuration")
    ):
        raise AssertionError(
            "qualified verdict lacks scoped configuration and traffic proof"
        )
    if expected == "no" and qualification.get("remediation") != [
        "Set the High accuracy action to Block on example-lab/fixture-policy."
    ]:
        raise AssertionError("No verdict lacks verified policy remediation")


def replay_protection(pane: str, root: Path, evidence: dict, verdict: str) -> None:
    """Submit a combined policy and traffic request and verify the resulting card."""
    prompt = (
        f"/signatures qualify --app {APP} --request-id {evidence['requestId']} "
        f"--start {evidence['start']} --end {evidence['end']} {SIGNATURE}"
    )
    expect = {
        "application": APP,
        "operation": "coverage",
        "query": SIGNATURE,
        "evidence": evidence,
    }
    rendered_verdict = {"yes": "Yes", "no": "No", "failed": "Qualification failed"}[
        verdict
    ]
    display = [f"Verdict: {rendered_verdict}"]
    if verdict != "failed":
        action = "block" if verdict == "yes" else "report"
        display += [
            "Live traffic evidence",
            f"actual WAF action {action}",
            "Default · edge-a",
        ]
    if verdict == "no":
        display += ["Remediation", "Set the High accuracy action to Block"]
    reply(
        pane,
        root,
        prompt,
        expect,
        display=tuple(display),
        verify=lambda report: verify_protection(report, verdict),
    )


def protection_cases(
    server: WafServer, fixture: dict, evidence: dict
) -> Iterator[tuple[str, Callable[[str, Path], None]]]:
    """Exercise the binary decision gate, including an incomplete live result."""
    for event_case, verdict in (
        ("block", "yes"),
        ("report", "no"),
        ("missing-site", "failed"),
    ):
        responses = copy.deepcopy(fixture["base"])
        if event_case == "report":
            detection = responses[f"{CONFIG}/app_firewalls/fixture-policy"]["spec"][
                "detection_settings"
            ]
            detection["signature_selection_setting"] = {
                "signature_settings_by_accuracy": {"high_accuracy_action": "SIG_REPORT"}
            }
        with server.lock:
            server.verdict_responses = responses
            server.event_case = event_case
        yield (
            f"qualification-{verdict}",
            partial(replay_protection, evidence=evidence, verdict=verdict),
        )


def qualify_layout(
    server: WafServer, fixture: dict
) -> Iterator[tuple[str, Callable[[str, Path], None]]]:
    """Select cases for one terminal layout."""
    for case in fixture["cases"]:
        with server.lock:
            server.verdict_responses = {**fixture["base"], **case["responses"]}
        yield (
            case["id"],
            partial(verdict_case, server=server, fixture=fixture, case=case),
        )
    with server.lock:
        server.verdict_responses = None
    prompts = json.loads(MATRIX.read_text(encoding="utf-8"))
    [event_prompt] = [
        (prompt, args) for prompt, args in prompts if args and "evidence" in args
    ]
    prompt, expected = event_prompt
    for case, state, action in (
        ("block", "observed", "block"),
        ("report", "observed", "report"),
        ("different-request", "missing", None),
        ("malformed-peer", "unavailable", None),
        ("wrong-count", "unavailable", None),
        ("invalid-count", "unavailable", None),
    ):
        with server.lock:
            server.event_case = case
        yield (
            case,
            partial(
                qualify_event,
                prompt=prompt,
                expected=expected,
                state=state,
                action=action,
            ),
        )
    yield from protection_cases(server, fixture, expected["evidence"])


def qualify_verdicts(
    executable: Path, root: Path, server: WafServer, ready: str
) -> int:
    """Exercise every fixed expectation at two pane widths."""
    fixture = json.loads(VERDICTS.read_text(encoding="utf-8"))
    outcomes = {"PASS": 0, "FAIL": 0, "INCONCLUSIVE": 0}
    for layout, ratio in (("wide", "0.24"), ("narrow", "0.62")):
        for case, check in qualify_layout(server, fixture):
            try:
                with fixture_pane(executable, root, server, ready, ratio=ratio) as (
                    pane,
                    case_root,
                ):
                    check(pane, case_root)
            except InconclusiveEvidenceError as error:
                outcome, detail = "INCONCLUSIVE", str(error)
            except AssertionError as error:
                outcome, detail = "FAIL", str(error)
            else:
                outcome, detail = "PASS", ""
            outcomes[outcome] += 1
            print(f"{outcome} {layout} {case} {detail}".rstrip(), flush=True)
    print(json.dumps(outcomes), flush=True)
    if outcomes["FAIL"]:
        return 1
    return 2 if outcomes["INCONCLUSIVE"] else 0


def main() -> int:
    """Run every WAF intent and custom policy combination against the selected artifact."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument(
        "--prompt", choices=("all", "reported", "verdicts"), default="all"
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from a managed Herdr pane.")
    executable = args.executable.absolute()
    print(executable_version(executable), flush=True)
    cases = json.loads(MATRIX.read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="xcsh-waf-herdr-") as directory:
        root = Path(directory)
        ready = "xcsh WAF fixture shell ready"
        (root / ".zshrc").write_text(
            f"print -r -- {shlex.quote(ready)}\n", encoding="utf-8"
        )
        with WafServer(root) as fixture:
            worker = threading.Thread(target=fixture.serve_forever, daemon=True)
            worker.start()
            try:
                if args.prompt == "verdicts":
                    return qualify_verdicts(executable, root, fixture, ready)
                for index, (prompt, expected) in enumerate(cases, 1):
                    if expected is None or (args.prompt == "reported" and index != 4):
                        continue
                    with fixture_pane(executable, root, fixture, ready) as (
                        pane,
                        case_root,
                    ):
                        check_case(pane, case_root, fixture, prompt, expected)
                    print(f"PASS intent {index}", flush=True)
                if args.prompt == "all":
                    with fixture_pane(executable, root, fixture, ready) as (
                        pane,
                        case_root,
                    ):
                        for index, actions in enumerate(
                            itertools.product(ACTIONS, repeat=3), 1
                        ):
                            with fixture.lock:
                                fixture.actions = actions
                                fixture.policy = f"fixture-policy-{index}"
                                fixture.mode = "monitoring" if index % 2 else "blocking"
                            report = reply(
                                pane,
                                case_root,
                                f"What firewall is attached on {APP}?",
                                {"operation": "policy", "application": APP},
                                required=(fixture.policy, fixture.mode.title()),
                            )
                            settings = report["coverage"]["rows"][0]["routes"][0][
                                "settings"
                            ]
                            if settings["actions"] != dict(
                                zip(TIERS, actions, strict=True)
                            ):
                                raise AssertionError(
                                    "accuracy actions did not match fixture"
                                )
                            print(f"PASS custom policy {index}", flush=True)
            finally:
                fixture.shutdown()
                worker.join(timeout=5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
