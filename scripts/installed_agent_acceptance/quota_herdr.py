"""Drive the quota TUI in a disposable Ubuntu Herdr session using bun run dev."""

from __future__ import annotations

import argparse
import csv
import fcntl
import json
import os
import pathlib
import pty
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from contextlib import suppress
from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

from . import quota
from .common import Json, fail, text_content, write_json
from .provider import message_events
from .scenarios import RunOptions

ROOT = pathlib.Path(__file__).resolve().parents[2]
COMPACT_COLUMNS = 100
COMPOUND_SECTIONS = 3
ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)")


def herdr_binary() -> str:
    """Resolve the authorized local Herdr executable without invoking a shell."""
    binary = shutil.which("herdr")
    if binary is None:
        fail("Herdr is required on the Ubuntu workstation")
    return binary


def herdr(*args: str) -> str:
    """Call the Herdr server inherited by this managed pane."""
    result = subprocess.run(  # noqa: S603 - resolved executable and exact local pane arguments
        [herdr_binary(), *args], capture_output=True, text=True, timeout=10, check=False
    )
    if result.returncode:
        fail(f"Herdr {' '.join(args[:2])}: {result.stderr.strip()}")
    return result.stdout


class Pane:
    """Observe stable visible frames and submit logical keys to one pane."""

    def __init__(self, pane: str) -> None:
        """Bind observations to the returned pane identifier."""
        self.pane = pane
        self.screen = ""
        self.frames: dict[str, str] = {}

    def read(self) -> str:
        """Read the current viewport, stripping styling for text assertions."""
        self.screen = ANSI.sub(
            "",
            herdr("pane", "read", self.pane, "--source", "visible", "--ansi", "--raw"),
        )
        return self.screen

    def wait(
        self, label: str, predicate: Callable[[str], bool], *, before: str | None = None
    ) -> str:
        """Observe a stable frame newer than the frame before the last input."""
        deadline = time.monotonic() + 25
        previous = None
        while time.monotonic() < deadline:
            view = self.read()
            if view != before and predicate(view):
                if previous == view:
                    self.frames[label] = view
                    return view
                previous = view
            time.sleep(0.11)
        raise TimeoutError(label)

    @staticmethod
    def visible_text(view: str) -> str:
        """Keep wrapped labels readable across frame borders."""
        return " ".join(" ".join(row.strip(" │|") for row in view.splitlines()).split())

    def see(
        self,
        label: str,
        *values: str,
        absent: tuple[str, ...] = (),
        before: str | None = None,
    ) -> str:
        """Wait for the requested labels and for stale labels to disappear."""

        def matches(view: str) -> bool:
            text = self.visible_text(view)
            return all(item in text for item in values) and all(
                item not in text for item in absent
            )

        return self.wait(label, matches, before=before)

    def keys(self, *keys: str) -> str:
        """Send logical keys and return the pre-input viewport."""
        previous = self.read()
        for key in keys:
            herdr("pane", "send-keys", self.pane, key)
        return previous

    def text(self, value: str) -> None:
        """Paste text without interpreting shell or terminal control sequences."""
        herdr("pane", "send-text", self.pane, value)

    def submit(self, value: str) -> str:
        """Paste and submit one command or prompt."""
        before = self.read()
        self.text(value)
        if value.startswith("/context activate "):
            command, selector = value.rsplit(" ", 1)
            self.see(
                "profile selector in the editor",
                command,
                selector.split("@", 1)[0] + "@",
                before=before,
            )
        else:
            self.see(f"input ready for {value[:24]}", value[:24], before=before)
        herdr("pane", "send-keys", self.pane, "enter")
        return before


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
        self.responses["browse"] = browse
        for scenario in ("compound-normal", "compound-conflict"):
            for category in ("apis", "resources"):
                self.responses[scenario]["usage"]["body"][category] = browse["usage"][
                    "body"
                ][category]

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

    def picker(self) -> None:
        """Visit all category summaries and drill into each counter layout."""
        pane = self.pane
        self.begin(fixture="browse")
        start = len(self.wire())
        pane.text("/quo")
        pane.see("completion", "/quotas")
        pane.keys("esc", "ctrl+u")
        pane.submit("/quotas")
        pane.see(
            "picker", "Quota categories", "All", "Objects", "Resources", "API Limits"
        )
        self.expect(
            "Enter: open category" in pane.read(), "Picker shows its primary action"
        )
        pane.keys("esc")
        pane.see("cancel picker", absent=("Quota categories",))
        self.expect(
            len(self.wire()) == start, "Cancellation before selecting sends zero reads"
        )

        pane.submit("/quotas")
        pane.see("reopen picker", "Quota categories")
        descriptions = (
            "Overview across categories",
            "Object counts and remaining capacity",
            "Resource consumption and ceilings",
            "Request rates and bursts",
        )
        categories = (
            ("All", "Object quotas", "healthcheck"),
            ("Objects", "Object quotas", "healthcheck"),
            ("Resources", "Resource quotas", "compute"),
            ("API Limits", "API limits", "search"),
        )
        for index, (label, detail, key) in enumerate(categories):
            previous = pane.wait(
                f"picker focus before {label}",
                lambda view: (
                    "Quota categories" in view
                    and any(text in view for text in descriptions)
                ),
            )
            focused = next(i for i, text in enumerate(descriptions) if text in previous)
            if steps := (index - focused) % len(categories):
                pane.keys(*(["down"] * steps))
            pane.see(f"focus {label}", "Quota categories", descriptions[index])
            pane.keys("enter")
            pane.see(f"{label} summary", "Tenant quotas", "to open quota details")
            pane.keys("enter")
            pane.see(f"{label} table", "Tenant quota details", detail)
            self.details(label, key)
            pane.keys("esc")
            pane.see(
                f"{label} back to summary", "Tenant quotas", "to open quota details"
            )
            pane.keys("esc")
            view = pane.see(f"{label} back to picker", "Quota categories")
            if index == 1:
                self.expect(
                    "Object counts and remaining capacity" in view,
                    "Picker restores the selected category",
                )
        pane.keys("esc")
        pane.see("exit browsing", absent=("Quota categories",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"],
            "All four categories share one usage observation",
        )

    def details(self, label: str, key: str) -> None:
        """Exercise search, inspection, sorting, filtering, and category navigation."""
        pane = self.pane
        self.expect(
            all(x in pane.read() for x in ("F2", "F3", "F4")),
            f"{label} shows action hints",
        )
        if label == "All":
            pane.keys("tab")
            pane.see("Tab changes category", "Resource quotas")
            pane.keys("shift+tab")
            pane.see("Shift+Tab returns", "Object quotas")
            pane.see("first object row", "1/19")
            pane.keys("pagedown")
            pane.wait(
                "next object page",
                lambda view: bool(
                    re.search(r"Object quotas[^0-9]+(?:[2-9]|1[0-9])/19", view)
                ),
            )
            pane.keys("pageup")
            pane.see("previous object page", "1/19")
            pane.keys("down")
            pane.see("next object row", "2/19")
            pane.keys("up")
            pane.see("previous object row", "1/19")
            for mode in ("Key", "Used / rate", "Limit / burst", "Priority"):
                pane.keys("f2")
                pane.see(f"sort {mode}", f"F2 sort: {mode}")
                if mode == "Key":
                    pane.see("sort by exact key", "Fixture object 01")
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
        self.expect(
            "Enter to inspect" in pane.read(), f"{label} shows the inspect action"
        )
        table = pane.read()
        self.layouts[label] = "aligned" if "Counter" in table else "stacked"
        figures = ("Rate", "Burst", "Unit") if key == "search" else ("Used", "Limit")
        self.expect(
            all(value in table for value in figures),
            f"{label} table shows labeled figures",
        )
        pane.text("missing-fixture-counter")
        pane.see(f"{label} empty search", "No matching counters")
        pane.keys("esc")
        pane.see(
            f"{label} clear search",
            "Tenant quota details",
            absent=("No matching counters", "missing-fixture-counter"),
        )
        pane.text(key)
        pane.see(f"{label} exact search", "1/1")
        pane.keys("enter")
        pane.see(f"{label} inspect", "Quota counter")
        view = pane.read()
        if key not in view:
            pane.keys("pagedown")
            pane.see(f"{label} inspect key", key)
        pane.keys("esc")
        pane.see(f"{label} back to list", "Tenant quota details", "1/1")
        pane.keys("esc")
        pane.see(
            f"{label} clear retained search",
            "Tenant quota details",
            absent=(f"Search {key}",),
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
        """Check denied evidence and recovery through a fresh picker observation."""
        pane = self.pane
        self.begin(fixture="forbidden")
        start = len(self.wire())
        pane.submit("/quotas")
        pane.see("picker before denied read", "Quota categories")
        pane.keys("enter")
        pane.see(
            "denied usage", "Usage unavailable", "HTTP 403", "Check quota read access"
        )
        pane.keys("enter")
        pane.see("denied details", "Tenant quota details", "Unavailable")
        pane.keys("esc")
        pane.see("denied summary", "to open quota details")
        pane.keys("esc")
        pane.see("denied back to picker", "Quota categories")
        pane.keys("down")
        pane.keys("enter")
        pane.see("denied observation reused", "Usage unavailable")
        pane.keys("esc")
        pane.see("denied close picker", "Quota categories")
        pane.keys("esc")
        pane.see("denied editor", "127:default", absent=("Quota categories",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"],
            "Denied observation performs one usage read",
        )

        self.begin(fixture="browse")
        pane.submit("/quotas --category resources")
        pane.see("fresh resource recovery", "Resource quotas", "1 captured")
        pane.keys("esc")
        pane.see("recovered editor", "127:default", absent=("to open quota details",))
        self.expect(
            self.wire()[start:] == [f"GET {quota.USAGE}"] * 2,
            "A fresh report recovers after denial",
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
        pane.submit(f"/context activate {quota.CONTEXT_B}")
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
            "no captured quota report for the active XC context",
        )
        self.expect(
            len(self.wire()) == reads,
            "Reopening after a profile switch reads no endpoints",
        )

    def run(self) -> None:
        """Run the menu and conversation journeys from the connected editor."""
        pane = self.pane
        self.picker()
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
            absent=("to open quota details", "Quota categories"),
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


def in_pane(root: pathlib.Path) -> None:
    """Start one xcsh pane from an actual managed Herdr pane."""
    if os.environ.get("HERDR_ENV") != "1":
        fail("Run the driver in a managed Herdr pane")
    herdr("status", "server", "--json")
    current = json.loads(herdr("pane", "current", "--current"))["result"]["pane"]
    created = json.loads(
        herdr(
            "tab",
            "create",
            "--workspace",
            current["workspace_id"],
            "--cwd",
            str(ROOT),
            "--label",
            "Quota source audit",
            "--focus",
        )
    )["result"]
    pane = Pane(created["root_pane"]["pane_id"])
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
        command = shlex.join(
            [
                "env",
                "-i",
                *(f"{k}={v}" for k, v in env.items()),
                "bun",
                "run",
                "dev",
                "--cd",
                str(project),
                *args[1:],
            ]
        )
        herdr("pane", "run", pane.pane, command)
        pane.see("editor", "idle")
        audit = Audit(pane, fixture, profile, project)
        audit.begin()
        pane.submit(f"/context activate {quota.CONTEXT_A}")
        pane.wait(
            "authenticated profile",
            lambda _: any(
                event["endpoint"] == "context-a"
                and event["status"] == HTTPStatus.OK
                and event["credentialMatches"]
                for event in fixture.events.requests
            ),
        )
        pane.see("activated profile in the editor", "127:default")
        pane.submit("/context status")
        pane.see("context status", "F5 XC status", "Connected", "Saved profile")
        pane.keys("esc")
        pane.see("connected editor", absent=("F5 XC status",))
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
            },
        )
    finally:
        fixture.close()
        herdr("tab", "close", created["tab"]["tab_id"])


def owned_processes(root: pathlib.Path) -> list[int]:
    """Identify only processes using this run's private Herdr configuration."""
    identities = {
        f"HERDR_CONFIG_PATH={root / 'herdr/herdr.toml'}".encode(),
        f"PI_CODING_AGENT_DIR={root / 'profile/config/agent'}".encode(),
    }
    workers = []
    for process in pathlib.Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            if process.stat().st_uid == os.getuid() and identities.intersection(
                (process / "environ").read_bytes().split(b"\0")
            ):
                workers.append(int(process.name))
        except OSError:
            pass
    return workers


def run_session(
    root: pathlib.Path, columns: int, rows: int, theme: str, symbols: str
) -> Json:
    """Bootstrap a named private Herdr session and let its pane drive the test."""
    tls = root / "tls"
    tls.mkdir()
    openssl = shutil.which("openssl")
    if openssl is None:
        fail("OpenSSL is required for the loopback certificate")
    subprocess.run(  # noqa: S603 - resolved executable, synthetic localhost certificate
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(tls / "key.pem"),
            "-out",
            str(tls / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )
    home = root / "herdr"
    home.mkdir()
    runtime = home / "runtime"
    runtime.mkdir(mode=0o700)
    config = home / "herdr.toml"
    config.write_text(
        'onboarding = false\n[terminal]\ndefault_shell = "/bin/bash"\nshell_mode = "non_login"\n'
    )
    write_json(
        root / "appearance.json",
        {"theme": {"forceSlot": theme}, "symbolPreset": symbols},
    )
    name = root.name
    command = shlex.join(
        [
            sys.executable,
            "-B",
            "-m",
            __name__
            if __name__ != "__main__"
            else "scripts.installed_agent_acceptance.quota_herdr",
            "--inside",
            str(root),
        ]
    )
    marker = shlex.quote(str(home / "started"))
    (home / ".bashrc").write_text(
        'if [ "'
        "$"
        '{HERDR_ENV:-}" = 1 ] && mkdir '
        + marker
        + " 2>/dev/null; then\n"
        + command
        + "\nherdr session stop "
        + shlex.quote(name)
        + "\nfi\n"
    )
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "SHELL": "/bin/bash",
        "HERDR_CONFIG_PATH": str(config),
        "XDG_RUNTIME_DIR": str(runtime),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_STATE_HOME": str(home / "state"),
        "XDG_DATA_HOME": str(home / "data"),
    }
    master, slave = pty.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))

    def setup_tty() -> None:
        os.setsid()
        fcntl.ioctl(0, termios.TIOCSCTTY, 0)

    process = subprocess.Popen(  # noqa: S603 - resolved executable and owned session
        [herdr_binary(), "--session", name],
        cwd=ROOT,
        env=env,
        stdin=slave,
        stdout=slave,
        stderr=slave,
        preexec_fn=setup_tty,  # noqa: PLW1509 - bootstrap has one thread
    )
    os.close(slave)
    try:
        deadline = time.monotonic() + 480
        while process.poll() is None and time.monotonic() < deadline:
            if select.select([master], [], [], 0.2)[0]:
                try:
                    os.read(master, 65536)
                except OSError:
                    break
        result = root / "result.json"
        return (
            json.loads(result.read_text())
            if result.is_file()
            else {"error": "Managed pane produced no receipt"}
        )
    finally:
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)
        os.close(master)
        deadline = time.monotonic() + 10
        while owned_processes(root) and time.monotonic() < deadline:
            time.sleep(0.1)
        for pid in owned_processes(root):
            with suppress(ProcessLookupError):
                os.kill(pid, signal.SIGTERM)
        deadline = time.monotonic() + 5
        while owned_processes(root) and time.monotonic() < deadline:
            time.sleep(0.1)
        if owned_processes(root):
            fail("Private Herdr session is still active")
        time.sleep(0.2)


def main() -> int:
    """Run one or more terminal sizes and emit synthetic acceptance evidence."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inside", type=pathlib.Path, help=argparse.SUPPRESS)
    parser.add_argument("--size", action="append", default=[])
    parser.add_argument("--output", type=pathlib.Path)
    args = parser.parse_args()
    if args.inside:
        in_pane(args.inside)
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
            report = run_session(pathlib.Path(temporary), columns, rows, theme, symbols)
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
