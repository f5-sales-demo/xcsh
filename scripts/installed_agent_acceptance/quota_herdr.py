"""Drive the quota TUI in a disposable Ubuntu Herdr session using bun run dev."""

from __future__ import annotations

import argparse
import csv
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Sequence

from . import quota
from .common import Json, fail, text_content, write_json
from .herdr_session import (
    Pane,
    activate_fixture,
    herdr,
    run_session,
    source_pane,
    start_source,
)
from .provider import message_events
from .scenarios import RunOptions

ROOT = pathlib.Path(__file__).resolve().parents[2]
COMPACT_COLUMNS = 100
# The private Herdr configuration includes the default sidebar and tab bar.
HERDR_SIDEBAR_COLUMNS = 26
HERDR_TAB_ROWS = 1
COMPOUND_SECTIONS = 3


def shows_rate_with_unit(view: str) -> bool:
    """Read the rate and unit from one cell even when the table wraps."""
    if "60 per minute" in Pane.visible_text(view):
        return True
    lines = view.splitlines()
    for index, header in enumerate(lines):
        if all(label in header for label in ("API Endpoint", "Rate Limit", "Burst")):
            start, end = header.index("Rate Limit"), header.index("Burst")
            cell = " ".join(line[start:end].strip() for line in lines[index + 2 :])
            return "60 per minute" in cell
    return False


class Fixture(quota.QuotaFixture):
    """Provide controlled inputs for read order, status, and fallback tests."""

    def __init__(self, private: pathlib.Path, options: RunOptions) -> None:
        """Provide enough data to page and render all three quota categories."""
        super().__init__(private, options)
        browse = deepcopy(self.responses["normal"])
        counters = browse["usage"]["body"]["objects"]
        for index in range(1, 18):
            counters[f"fixture-object-{index:02}"] = {
                "display_name": f"Fixture object {index:02}",
                "description": "A long synthetic description for measuring narrow table wrapping.",
                "usage": {"current": index},
                "limit": {"maximum": 36},
            }
        body = browse["usage"]["body"]
        counters["healthcheck"]["description"] = (
            "A synthetic health check description used to demonstrate wrapping. "
            "The quota details preserve the full text: this description keeps its final sentence."
        )
        self.responses["browse"] = browse
        for scenario in ("compound-normal", "compound-conflict"):
            for category in ("apis", "resources"):
                self.responses[scenario]["usage"]["body"][category] = deepcopy(
                    body[category]
                )

        console_usage = json.loads((quota.DIALOGUES / "console-usage.json").read_text())
        for category, items in console_usage.items():
            body[category].update(items)
        changed = deepcopy(browse)
        changed["usage"]["body"]["resources"]["example.unlimited"]["display_name"] = (
            "Updated uncapped compute"
        )
        self.responses["browse-changed"] = changed

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Let the utility choose its first validated option deterministically."""
        if "Classify only F5 XC tenant quota reads" in json.dumps(
            body.get("system", "")
        ):
            return message_events(body["model"], text="[0]")
        return super().provider_response(body)


class Audit:
    """Check the TUI and independently reconcile journal, provider, and wire events."""

    def __init__(
        self, pane: Pane, fixture: Fixture, profile: pathlib.Path, project: pathlib.Path
    ) -> None:
        """Keep wire and journal evidence separate from rendered observations."""
        self.pane = pane
        self.fixture = fixture
        self.profile = profile
        self.project = project
        self.checks: list[str] = []
        self.findings: list[str] = []
        self.layouts: dict[str, str] = {}

    def expect(self, condition: object, label: str) -> None:
        """Collect a usability failure without skipping later reachable steps."""
        (self.checks if condition else self.findings).append(label)

    def quota_events(self) -> list[Json]:
        """Select every quota read and any attempted non-read request."""
        return [
            row
            for row in self.fixture.events.requests
            if row["path"] in (quota.USAGE, quota.LIMITS)
            or row["path"].endswith("/healthchecks")
            or row["method"] not in ("GET", "HEAD")
        ]

    def wire(self) -> list[str]:
        """Return the sequenced read method and path independently from pane text."""
        return [f"{row['method']} {row['path']}" for row in self.quota_events()]

    def begin(
        self, prompt: str = "", fixture: str = "compound-normal", **action: object
    ) -> None:
        """Select a deterministic response for the next application interaction."""
        self.fixture.begin(
            "herdr",
            1,
            {
                "user": prompt,
                "action": {
                    "fixture": fixture,
                    "tenant": "example-alpha",
                    "namespace": "default",
                    **action,
                },
            },
        )

    def browse(self) -> None:
        """Visit all three Console tabs and the pressure overview using one read."""
        pane = self.pane
        self.begin(fixture="browse")
        start = len(self.wire())
        pane.text("/quo")
        pane.see("completion", "/quotas")
        pane.keys("esc", "ctrl+u")
        pane.submit("/quotas")
        pane.see(
            "default quota tab",
            "[Object Limits]",
            "API Limits",
            "Resource Limits",
            "Selected 1",
        )
        self.navigation()
        pane.keys("f6")
        pane.see("pressure overview", "Tenant quotas", "to open quota details")
        pane.keys("esc")
        pane.see("return from pressure overview", "[Object Limits]", "Selected 1")

        for label, key, columns in (
            (
                "Object Limits",
                "healthcheck",
                (
                    "Quota Type",
                    "Object Name",
                    "Quota Value",
                    "Current Usage",
                    "Quota Used",
                    "Description",
                ),
            ),
            (
                "API Limits",
                "example.schema.QueryAPI.List",
                ("API Endpoint", "Object Name", "Rate Limit", "Burst", "Description"),
            ),
            (
                "Resource Limits",
                "example.compute",
                (
                    "Resource Name",
                    "Object Name",
                    "Quota Value",
                    "Current Usage",
                    "Quota Used",
                    "Description",
                ),
            ),
        ):
            pane.see(f"open {label}", f"[{label}]", "Selected 1")
            self.table(label, key, columns)
            pane.keys("tab")
        pane.see(
            "return to first tab", "[Object Limits]", "healthcheck", "Rows 1-1 of 1"
        )
        pane.keys("shift+tab")
        pane.see(
            "restore resource search", "[Resource Limits]", "Search > example.compute"
        )
        pane.keys("shift+tab")
        pane.see(
            "restore API search",
            "[API Limits]",
            "Search > example.schema.QueryAPI.List",
        )
        pane.keys("shift+tab")
        pane.see("restore object search", "[Object Limits]", "Search > healthcheck")
        pane.keys("f4")
        pane.see("table export", "Export quota report")
        pane.keys("esc")
        pane.see(
            "table export cancellation restores search",
            "[Object Limits]",
            "Search > healthcheck",
        )
        pane.keys("esc", "esc")
        pane.see("exit browsing", "127:default", absent=("[Object Limits]",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"],
            "All three tabs share one usage observation",
        )

    def navigation(self) -> None:
        """Exercise row and page boundaries plus the existing sort and status controls."""
        pane = self.pane
        pane.keys("pageup")
        pane.see("first page boundary", "Selected 1")
        pane.keys("pagedown")
        pane.wait(
            "second object page",
            lambda view: bool(re.search(r"Selected (?:[2-9]|[1-9][0-9]+)\b", view)),
        )
        pane.keys("pageup")
        pane.see("previous object page", "Selected 1")
        pane.keys("down")
        pane.see("next object row", "Selected 2")
        pane.keys("up")
        pane.see("previous object row", "Selected 1")
        for mode in ("Used / rate", "Limit / burst", "Priority", "Key"):
            pane.keys("f2")
            pane.see(f"sort {mode}", f"F2 sort: {mode}")
        for status in (
            "Usage above zero limit",
            "Exhausted",
            "Tight",
            "Conflict",
            "Unknown",
            "Available",
            "No quota allocated",
            "No finite cap",
            "Reported",
            "All",
        ):
            pane.keys("f3")
            pane.see(f"filter {status}", f"F3 filter: {status}")
            if status == "Exhausted":
                pane.see("no exhausted counters", "No matching counters")

    def table(self, label: str, key: str, columns: tuple[str, ...]) -> None:
        """Check Console column order and inspect an exact searchable counter."""
        pane = self.pane
        view = pane.see(f"{label} headings", *columns)
        positions = [view.index(column) for column in columns]
        self.expect(
            positions == sorted(positions), f"{label} columns are in Console order"
        )
        header = next(line for line in view.splitlines() if columns[0] in line)
        aligned = all(column in header for column in columns)
        self.layouts[label] = "aligned" if aligned else "stacked"
        if aligned:
            self.expect(
                "  " in header.strip(" │|"), f"{label} has separate aligned columns"
            )
        else:
            self.expect(
                all(f"{column}:" in view for column in columns),
                f"{label} stacks labeled fields",
            )
        self.expect(
            "Enter to inspect" in pane.visible_text(view), f"{label} offers inspection"
        )
        pane.text("missing-fixture-counter")
        pane.see(f"{label} empty search", "No matching counters", "0 rows")
        pane.keys("esc")
        pane.see(
            f"{label} clear search", f"[{label}]", absent=("No matching counters",)
        )
        pane.text(key)
        pane.see(f"{label} exact search", "Rows 1-1 of 1")
        if label == "API Limits":
            pane.wait("combined rate and unit", shows_rate_with_unit)
            pane.keys("pagedown")
            pane.see("last page boundary", "Selected 1")
        pane.keys("enter")
        pane.see(f"{label} inspect", "Quota details", "Exact key", key)
        if label == "Object Limits":
            pane.keys("pagedown")
            pane.see("full object description", "description keeps its final sentence.")
            pane.keys("pageup")
            pane.see("return to exact key", "Exact key healthcheck")
        pane.keys("esc")
        pane.see(
            f"{label} restores table focus",
            f"[{label}]",
            "Rows 1-1 of 1",
            f"Search > {key}",
        )

    def chat(
        self,
        prompt: str,
        expected: Json,
        reads: Sequence[str] = (),
        *,
        fixture: str = "compound-normal",
        classifier_calls: int = 0,
    ) -> Json:
        """Bind one canonical tool call and ordered GETs to one exact submitted turn."""
        pane = self.pane
        self.begin(prompt, fixture)
        start, providers = len(self.wire()), len(self.fixture.events.provider)
        pane.submit(prompt)
        results: list[Json] = []

        def complete(_: str) -> bool:
            messages = quota.current_messages(self.profile, prompt)
            results[:] = messages
            return any(
                m["role"] == "assistant" and m["stopReason"] in ("stop", "error")
                for m in messages
            )

        pane.wait(prompt, complete)
        calls = [
            part
            for message in results
            if message["role"] == "assistant"
            for part in message["content"]
            if part["type"] == "toolCall"
        ]
        reports = [message for message in results if message["role"] == "toolResult"]
        self.expect(
            len(calls) == len(reports) == 1
            and calls[0]["name"] == reports[0]["toolName"] == "xcsh_quotas",
            f"{prompt} canonical dispatch",
        )
        if not calls or not reports:
            fail("Turn missing quota tool call")
        self.expect(calls[0]["arguments"] == expected, f"{prompt} exact arguments")
        self.expect(
            self.wire()[start:] == [f"GET {path}" for path in reads],
            f"{prompt} ordered read set",
        )
        requests = self.fixture.events.provider[providers:]
        self.expect(
            sum(
                "Classify only F5 XC tenant quota reads"
                in json.dumps(body.get("system", ""))
                for body in requests
            )
            == classifier_calls,
            f"{prompt} classifier count",
        )
        if not reads:
            clarification = text_content(reports[0]).strip()
            self.expect(
                clarification.startswith("Which") and not reports[0].get("details"),
                f"{prompt} asks for missing information without a quota report",
            )
            pane.see(f"{prompt} visible clarification", clarification)
        return reports[0]

    def conversations(self) -> None:
        """Run capacity, namespace inventory, comparisons, refresh and ambiguity."""
        health = {"key": "healthcheck", "category": "objects"}
        requests = {
            "requests": [
                {"category": "apis"},
                {**health, "count": 3, "verifyLimits": True},
                {**health, "inventoryNamespace": "demo"},
            ]
        }
        routes = [quota.USAGE, quota.LIMITS, "/api/config/namespaces/demo/healthchecks"]
        prompt = "Show the API rate limits, check if I can add three healthchecks against the configured limit, and show healthcheck inventory in namespace demo."
        report = self.chat(prompt, requests, routes)
        self.expect(
            "1 API limit\n" in text_content(report),
            "Compound summary uses singular counter labels",
        )
        self.expect(
            "healthcheck · namespace inventory" in text_content(report),
            "Compound summary labels named inventory separately",
        )
        self.expect(
            "more pages available" in text_content(report),
            "Compound report preserves pagination",
        )
        self.chat("Refresh both.", requests, routes)
        self.chat("What about three?", {})
        self.chat(
            "Can I add three healthchecks?", {**health, "count": 3}, [quota.USAGE]
        )
        self.chat("What about two?", {**health, "count": 2}, [quota.USAGE])
        report = self.chat(
            "Compare that against the configured limit.",
            {**health, "verifyLimits": True},
            routes[:2],
            fixture="compound-conflict",
        )
        self.expect(
            "endpoints disagree" in text_content(report),
            "Comparison shows conflicting endpoint evidence",
        )
        self.chat(
            "Fetch the tenant API throttling quotas.",
            {"category": "apis"},
            [quota.USAGE],
        )
        self.chat(
            "Put our tenant throttling envelope on screen.",
            {"category": "apis"},
            [quota.USAGE],
            classifier_calls=1,
        )
        self.chat("Can I add three more?", {})
        self.chat("Healthchecks.", {**health, "count": 3}, [quota.USAGE])

    def independent_requests(self) -> None:
        """Keep grouped capacity, a different limit comparison, and inventory in order."""
        health = {"key": "healthcheck", "category": "objects"}
        origin = {"key": "origin_pool", "category": "objects"}
        report = self.chat(
            "Can I add three healthchecks and two origin pools; verify origin pools against the configured limit; show healthcheck inventory in namespace demo.",
            {
                "requests": [
                    {**health, "count": 3},
                    {**origin, "count": 2},
                    {**origin, "verifyLimits": True},
                    {**health, "inventoryNamespace": "demo"},
                ]
            },
            [quota.USAGE, quota.LIMITS, "/api/config/namespaces/demo/healthchecks"],
        )
        self.expect(
            "origin_pool · configured limit comparison" in text_content(report),
            "Grouped capacity keeps the independent comparison",
        )
        self.chat(
            "Check capacity for three healthchecks and verify origin pools against the configured limit.",
            {"requests": [{**health, "count": 3}, {**origin, "verifyLimits": True}]},
            [quota.USAGE, quota.LIMITS],
        )

    def export(self, kind: str, *, cancel: bool = False) -> None:
        """Exercise the format menu, destination input and reviewed file action."""
        pane = self.pane
        pane.keys("f4")
        pane.see(f"export menu {kind}", "Export quota report", "CSV", "JSON")
        if kind == "JSON":
            pane.keys("down")
        pane.keys("enter")
        title = f"Save quota report as {kind}"
        pane.see(f"filename {kind}", title)
        target = self.project / f"quota-uat.{kind.lower()}"
        before = target.read_bytes() if target.is_file() else None
        pane.submit(target.name)
        confirm = "Save quota report" if before is None else "Replace file"
        pane.see(f"review {kind}", confirm, "Cancel", absent=(title,))
        pane.keys("enter" if cancel else "down", *([] if cancel else ["enter"]))
        if cancel:
            pane.see(f"cancel export {kind}", "Tenant quotas")
            after = target.read_bytes() if target.is_file() else None
            self.expect(
                after == before, "Cancelled review preserves existing destination state"
            )
        else:
            pane.see(f"saved {kind}", "Quota report saved")
            self.expect(target.is_file(), f"{kind} export exists")
            if kind == "CSV":
                rows = list(csv.DictReader(target.read_text().splitlines()))
                self.expect(
                    [row["request"] for row in rows] == ["1", "2", "3"],
                    "CSV preserves the compound request order",
                )
                self.expect(
                    rows[-1]["inventory_namespace"] == "demo",
                    "CSV preserves named inventory scope",
                )
            else:
                sections = json.loads(target.read_text())["report"]["requests"]
                self.expect(
                    len(sections) == COMPOUND_SECTIONS,
                    "JSON preserves all compound requests",
                )
                self.expect(
                    sections[-1]["report"]["inventory"]["more"],
                    "JSON preserves inventory pagination",
                )

    def error_recovery(self) -> None:
        """Retain successful rows on refresh failure and recover on the same tab."""
        pane = self.pane
        self.begin(fixture="browse")
        start = len(self.wire())
        pane.submit("/quotas --category resources")
        view = pane.see(
            "open directly on resources", "[Resource Limits]", "Observed", "Selected 1"
        )
        observed = re.search(r"Observed (\S+)", pane.visible_text(view))
        self.expect(observed is not None, "The initial observation has a timestamp")
        pane.text("example.unlimited")
        pane.see("uncapped resource", "Not applicable", "N/A")
        self.begin(fixture="forbidden")
        pane.keys("f5")
        denied = pane.see(
            "failed refresh", "Refresh failed", "HTTP 403", "Not applicable"
        )
        self.expect(
            observed and observed[1] in denied,
            "A failed refresh retains the earlier observation",
        )
        self.begin(fixture="browse-changed")
        pane.keys("f5")
        pane.see(
            "successful refresh",
            "Updated uncapped compute",
            absent=("Refresh failed", "Refreshing"),
        )
        pane.keys("enter")
        pane.see("refresh retains exact selection", "Exact key example.unlimited")
        pane.keys("esc", "esc", "esc")
        pane.see("recovered editor", "127:default", absent=("[Resource Limits]",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"] * 3,
            "Open and each refresh read usage exactly once",
        )

        self.begin(fixture="forbidden")
        pane.submit("/quotas")
        pane.see("initial denial", "[Object Limits]", "Usage unavailable", "HTTP 403")
        pane.keys("tab")
        pane.see("denied observation reused", "[API Limits]", "Usage unavailable")
        pane.keys("esc")
        pane.see("denied editor", "127:default", absent=("[API Limits]",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"] * 4,
            "An initial denial sends one usage read",
        )

    def revalidate_scope(self) -> None:
        """Keep tenant counters across namespace changes and isolate operating profiles."""
        pane = self.pane
        api = {"category": "apis"}
        health = {"key": "healthcheck", "category": "objects"}
        self.chat(
            "Show API limits and show healthcheck inventory in namespace demo.",
            {"requests": [api, {**health, "inventoryNamespace": "demo"}]},
            [quota.USAGE, "/api/config/namespaces/demo/healthchecks"],
        )
        pane.submit("/namespace demo")
        pane.see("changed namespace in editor", "127:demo")
        refreshed = self.chat(
            "Refresh all of them.",
            {"requests": [api, health]},
            [quota.USAGE],
        )
        details = refreshed.get("details") or {}
        self.expect(
            details.get("targetNamespace") == "demo",
            "Refresh journals the newly selected namespace",
        )
        self.expect(
            all(
                not section["report"].get("inventory")
                for section in details.get("requests", [])
            ),
            "Namespace switch removes inherited inventory evidence",
        )

        start, reads = len(self.fixture.events.requests), len(self.wire())
        pane.submit(f"/login activate {quota.CONTEXT_B}")
        pane.wait(
            "second profile verified",
            lambda _: any(
                event["endpoint"] == "context-b"
                and event["credentialMatches"]
                and event["status"] == HTTPStatus.OK
                for event in self.fixture.events.requests[start:]
            ),
        )
        pane.see("second profile editor", "127:default")
        pane.submit("/quotas --last")
        pane.see(
            "previous profile report excluded",
            "no captured quota report for the active XC login profile",
        )
        self.expect(
            len(self.wire()) == reads,
            "Reopening after a profile switch reads no endpoints",
        )

    def run(self) -> None:
        """Run the menu and conversation journeys from the connected editor."""
        pane = self.pane
        self.browse()
        self.conversations()
        self.independent_requests()
        self.error_recovery()
        health = {"key": "healthcheck", "category": "objects"}
        self.chat(
            "Show API limits; verify healthcheck against the configured limit; show healthcheck inventory in namespace demo.",
            {
                "requests": [
                    {"category": "apis"},
                    {**health, "verifyLimits": True},
                    {**health, "inventoryNamespace": "demo"},
                ]
            },
            [quota.USAGE, quota.LIMITS, "/api/config/namespaces/demo/healthchecks"],
        )
        start = len(self.wire())
        pane.submit("/quotas --last")
        pane.see("reopen latest", "Tenant quotas", "to open quota details")
        pane.keys("f4")
        pane.see(
            "format cancellation menu", "Export quota report", "Enter: choose format"
        )
        pane.keys("esc")
        pane.see(
            "return from format menu", "Tenant quotas", absent=("Export quota report",)
        )
        pane.keys("f4")
        pane.see("filename cancellation menu", "Export quota report")
        pane.keys("enter")
        pane.see("filename cancel", "Save quota report as CSV")
        pane.keys("esc")
        pane.see(
            "return from filename",
            "Tenant quotas",
            absent=("Save quota report as CSV",),
        )
        self.export("CSV", cancel=True)
        self.export("CSV")
        (self.project / "quota-uat.csv").write_text(
            "previous fixture export", encoding="utf-8"
        )
        self.export("CSV", cancel=True)
        self.export("CSV")
        self.export("JSON")
        pane.keys("esc")
        pane.see(
            "leave reopened report", "127:default", absent=("to open quota details",)
        )
        self.expect(
            len(self.wire()) == start, "Reopen and export reuse captured evidence"
        )
        pane.submit("/quotas healthcheck --count 0")
        pane.see("invalid typed quantity", "positive safe integer")
        self.expect(len(self.wire()) == start, "Invalid input reads no endpoints")
        self.begin()
        pane.submit("/quotas healthcheck --count 1")
        pane.see("typed report", "Tenant quotas", "Requested 1")
        pane.keys("esc")
        pane.see(
            "direct exit",
            "127:default",
            absent=("to open quota details", "[Object Limits]"),
        )
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"],
            "Typed query reads exactly once",
        )
        self.revalidate_scope()
        self.expect(
            all(
                event["endpoint"] == "context-a"
                and event["credentialMatches"]
                and event["method"] == "GET"
                for event in self.quota_events()
            ),
            "All quota requests match the operating profile and use GET",
        )


def in_pane(root: pathlib.Path, expected_viewport: str | None = None) -> None:
    """Start one xcsh pane from an actual managed Herdr pane."""
    pane, tab = source_pane("Quota source audit")
    tls = root / "tls"
    fixture = Fixture(
        root,
        RunOptions(
            pathlib.Path("bun"),
            root,
            "deterministic",
            {"version": "Ubuntu source"},
            tls,
            None,
            shared_profiles=True,
        ),
    )
    audit = None
    try:
        profile, project, env, args = quota.make_profile(
            root,
            fixture,
            pathlib.Path("bun"),
            "deterministic",
            tls,
            None,
            scripted_family=True,
        )
        configuration = profile / "config/agent/config.yml"
        config = json.loads(configuration.read_text())
        config.update(json.loads((root / "appearance.json").read_text()))
        write_json(configuration, config)
        args[args.index("--tools") + 1] = "xcsh_quotas"
        start_source(pane, project, env, args)
        layout = json.loads(herdr("pane", "layout", "--pane", pane.pane))["result"][
            "layout"
        ]
        rect = next(p["rect"] for p in layout["panes"] if p["pane_id"] == pane.pane)
        viewport = f"{rect['width']}x{rect['height']}"
        if expected_viewport and viewport != expected_viewport:
            fail(f"Herdr viewport {viewport}, expected {expected_viewport}")
        audit = Audit(pane, fixture, profile, project)
        audit.begin()
        activate_fixture(pane, quota.CONTEXT_A, fixture.events.requests)
        audit.run()
    except Exception as error:
        write_json(
            root / "result.json",
            {
                "error": str(error),
                "checks": audit.checks if audit else [],
                "findings": audit.findings if audit else [],
                "last": pane.screen,
                "frames": pane.frames,
            },
        )
        raise
    else:
        write_json(
            root / "result.json",
            {
                "checks": audit.checks,
                "findings": audit.findings,
                "frames": pane.frames,
                "layouts": audit.layouts,
                "viewport": viewport,
            },
        )
    finally:
        fixture.close()
        herdr("tab", "close", tab)


def main() -> int:
    """Run one or more terminal sizes and emit synthetic acceptance evidence."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inside", type=pathlib.Path, help=argparse.SUPPRESS)
    parser.add_argument("--expected-viewport", help=argparse.SUPPRESS)
    parser.add_argument("--size", action="append", default=[])
    parser.add_argument("--output", type=pathlib.Path)
    args = parser.parse_args()
    if args.inside:
        in_pane(args.inside, args.expected_viewport)
        return 0
    git = shutil.which("git")
    if git is None:
        fail("Git is required for source provenance")
    revision = subprocess.check_output(  # noqa: S603 - resolved executable and fixed argv
        [git, "rev-parse", "HEAD"],
        cwd=ROOT,
        text=True,
    ).strip()
    os.umask(0o077)
    failed = False
    reports = []
    for size in args.size or ["150x42", "100x30", "68x22", "90x17"]:
        columns, rows = map(int, size.split("x"))
        theme, symbols = (
            ("light", "ascii") if columns <= COMPACT_COLUMNS else ("dark", "unicode")
        )
        with tempfile.TemporaryDirectory(prefix="xcsh-quota-herdr-") as temporary:
            report = run_session(
                pathlib.Path(temporary),
                columns + HERDR_SIDEBAR_COLUMNS,
                rows + HERDR_TAB_ROWS,
                theme,
                symbols,
                "scripts.installed_agent_acceptance.quota_herdr",
                ("--expected-viewport", size),
            )
        reports.append(
            {
                "revision": revision,
                "size": size,
                "theme": theme,
                "symbols": symbols,
                **report,
            }
        )
        summary = {key: report[key] for key in ("error", "findings") if key in report}
        print(
            json.dumps(
                {
                    "size": size,
                    "viewport": report.get("viewport"),
                    "checks": len(report.get("checks", [])),
                    "frames": len(report.get("frames", {})),
                    "layouts": report.get("layouts"),
                    **summary,
                }
            ),
            flush=True,
        )
        failed |= bool(report.get("findings") or report.get("error"))
    if args.output:
        write_json(args.output, reports)
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
