# ruff: noqa: EM101, EM102, PLR2004, T201, TRY003
"""Verify WAF requests, structured results, and rendered cards in a disposable Herdr pane."""

from __future__ import annotations

import argparse
import itertools
import json
import os
import re
import shlex
import tempfile
import threading
from contextlib import contextmanager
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
    from collections.abc import Iterator

MATRIX = Path(__file__).resolve().parents[1] / "test/fixtures/waf-intents.json"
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
            server.reads.append(("GET", path))
            payload = server.payload(path)
        self.reply(
            200 if payload is not None else 404, json.dumps(payload or {}).encode()
        )

    def do_POST(self) -> None:  # noqa: N802  # pylint: disable=invalid-name
        """Return a single exact synthetic event to the event reader."""
        server = cast("WafServer", self.server)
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
            "signatures": [{"id": SIGNATURE}],
        }
        self.reply(200, json.dumps({"events": [event], "total_hits": 1}).encode())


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


def reply(
    pane: str,
    root: Path,
    prompt: str,
    expected: dict,
    *,
    required: tuple[str, ...] = (),
    display: tuple[str, ...] = (),
) -> dict:
    """Require one new assessment and a matching visible card."""
    old_entries = reports(root)
    old_view = rendered(pane)
    herdr("pane", "send-text", pane, prompt)
    herdr("pane", "send-keys", pane, "enter")
    wait_for(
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

    wait_for(matches_rendered, 10, "matching WAF card is absent or clipped")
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
    executable: Path, root: Path, server: WafServer, ready: str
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
                "0.24",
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


def main() -> int:
    """Run every WAF intent and custom policy combination against the selected artifact."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--prompt", choices=("all", "reported"), default="all")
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
