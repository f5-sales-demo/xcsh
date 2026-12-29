"""Verify XC Support and mixed read routing with a private Herdr and loopback XC."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shlex
import tempfile
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from . import quota
from .common import AcceptanceError, Json, fail, text_content, write_json
from .credentials import stage_provider_credential
from .herdr_session import (
    ROOT,
    activate_fixture,
    herdr,
    run_session,
    source_pane,
    start_source,
)

if TYPE_CHECKING:
    from .herdr_session import Pane

from .provider import message_events
from .scenarios import RunOptions

COMPACT_COLUMNS = 100
PUBLIC_USED = 3
PUBLIC_LIMIT = 12
DRIVER = "scripts.installed_agent_acceptance.support_herdr"
TICKET = "01234567"
BASE = "/api/web/namespaces/system"
STANDARD = f"{BASE}/customer_supports?report_fields=spec"
ADMIN = f"{BASE}/admin/customer_supports?report_fields=spec"
DETAIL = f"{BASE}/customer_supports/{TICKET}"
COMMENTS = f"{BASE}/customer_support/fixture-case/comments"
OPEN_TICKET = "01234568"
OPEN_DETAIL = f"{BASE}/customer_supports/{OPEN_TICKET}"
OPEN_COMMENTS = f"{BASE}/customer_support/fixture-open/comments"
VERIFY_QUOTA = (
    "Check case " + OPEN_TICKET + " for the quota increase request and verify it."
)
FIX_VERIFICATION = "Now verify the fix"
PLAN_PROMPT = "Extract reported XC resource clues"
AUDIT = "/api/data/namespaces/default/audit_logs"
AUDIT_TIME = (datetime.now(UTC) - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
SUBJECT = "Synthetic connection incident"
SYNOPSIS_PROMPT = "Write a short Support case synopsis"
SYNOPSIS_UNAVAILABLE = "Synopsis unavailable."
SCRIPTED_UTILITY = "claude-haiku-5-5"
LIVE_FAMILIES = {
    "abliteration": (
        "Abliteration",
        "Abliteration · Chat Completions",
        "abliteration/abliterated-model-large-flash",
    ),
    "openai-codex": (
        "ChatGPT Plus/Pro",
        "OpenAI · ChatGPT Plus/Pro",
        "openai-codex/gpt-6-luna",
    ),
}
SYNOPSIS = "Support documented recovery after replacing the synthetic test certificate."
QUOTA_PROMPT = "show the public virtual host quota"
SUPPORT_PROMPT = f"summarize ticket {TICKET}"
PARTS = {
    "xcsh_support": {"action": "summarize", "caseId": TICKET},
    "xcsh_quotas": {"key": "virtual_host.public", "category": "objects"},
}
SPEC = {
    "tp_id": TICKET,
    "subject": SUBJECT,
    "description": (
        "Synthetic test requests failed the handshake.\n"
        "Origin pool pool-demo in namespace default.\n"
        "Expected pool-demo spec.port to be 443."
    ),
    "namespace": [{"name": "default", "namespace": "system"}],
    "update_at": AUDIT_TIME,
    "status": "STATUS_RESOLVED",
    "type": "TYPE_TECHNICAL_SUPPORT",
    "created_at": "2026-11-20T12:00:00Z",
}
OPEN_SPEC = {
    **SPEC,
    "tp_id": OPEN_TICKET,
    "subject": "Open fixture request",
    "description": "Please increase the public virtual host quota from 8 to 12.",
    "status": "STATUS_OPEN",
    "update_at": "2026-12-21T12:00:00Z",
}
REPLIES = [
    {
        "comment_id": "second",
        "author_name": "Distributed Cloud",
        "created_at": "2026-11-22T12:00:00Z",
        "plain_text": "Recovery was verified.",
    },
    {
        "comment_id": "first",
        "author_name": "Distributed Cloud",
        "created_at": "2026-11-21T12:00:00Z",
        "plain_text": "The test certificate was replaced.",
    },
]


def sidebar_synopsis(view: str) -> str:
    """Read the synopsis card without interleaving the picker in split layouts."""
    lines = view.splitlines()
    for index, row in enumerate(lines):
        if row.strip().endswith("Synopsis"):
            prefix = row.rsplit("Synopsis", 1)[0]
            divider = next(
                (separator for separator in ("│", "|") if separator in prefix), None
            )
            content = (
                line.rsplit(divider, 1)[-1].strip() if divider else line.strip()
                for line in lines[index + 1 :]
            )
            synopsis = []
            for line in content:
                if not line:
                    break
                synopsis.append(line)
            return " ".join(synopsis)
    return ""


class SupportFixture(quota.QuotaFixture):
    """Script Support evidence and route both requested reads through the provider on fallback."""

    accepts_tenant_writes = True  # The fixture admits only the exact audit search POST.
    order: tuple[str, ...] = ()
    denied = False
    partial = False
    hold = False
    unavailable_synopsis = False

    def __init__(self, root: pathlib.Path, options: RunOptions) -> None:
        """Provide an exact public virtual host quota for mixed turns."""
        super().__init__(root, options)
        self.responses["normal"]["usage"]["body"]["objects"]["virtual_host.public"] = {
            "display_name": "Public virtual hosts",
            "usage": {"current": PUBLIC_USED},
            "limit": {"maximum": PUBLIC_LIMIT},
        }

    def tenant_response(self, route: str) -> tuple[int | None, Json] | None:
        """Serve lists, ticket detail and replies independently of quota data."""
        if route in (STANDARD, ADMIN):
            row = {"name": "fixture-case", "get_spec": SPEC}
            active = {"name": "fixture-open", "get_spec": OPEN_SPEC}
            return 200, {"items": [row, active]}
        if route == DETAIL:
            if self.hold:
                self.gates.gated.set()
                self.gates.release.wait(15)
            if self.denied:
                return 403, {}
            return 200, {
                "metadata": {"name": "fixture-case", "namespace": "system"},
                "spec": SPEC,
            }
        exact: dict[str, Json] = {
            OPEN_DETAIL: {
                "metadata": {"name": "fixture-open", "namespace": "system"},
                "spec": OPEN_SPEC,
            },
            "/api/config/namespaces/default/origin_pools/pool-demo": {
                "metadata": {"name": "pool-demo", "namespace": "default"},
                "spec": {"port": 443},
            },
            quota.LIMITS: {
                "objects": {
                    "virtual_host.public": {"limit": {"maximum": PUBLIC_LIMIT}},
                }
            },
        }
        if route in exact:
            return 200, exact[route]
        if route.startswith((COMMENTS + "?", OPEN_COMMENTS + "?")):
            open_case = route.startswith(OPEN_COMMENTS + "?")
            return (
                (503, {})
                if self.partial and not open_case
                else (
                    200,
                    {
                        "comments": [] if open_case else REPLIES,
                        "all_comments_returned": True,
                    },
                )
            )
        return super().tenant_response(route)

    def tenant_exchange(
        self, event: Json, payload: object = None
    ) -> tuple[int, Json] | None:
        """Serve the read-only audit query with an exact retained event."""
        if (event["method"], event["path"]) != ("POST", AUDIT):
            return None
        if not event["credentialMatches"]:
            return 401, {}
        if not isinstance(payload, dict) or not (
            payload.get("namespace") == "default"
            and payload.get("query") == "{}"
            and payload.get("scroll") is True
            and payload["start_time"] < AUDIT_TIME < payload["end_time"]
        ):
            return 400, {}
        return 200, {
            "total_hits": "1",
            "logs": [
                {
                    "object_type": "origin_pool",
                    "object_name": "pool-demo",
                    "object_namespace": "default",
                    "time": AUDIT_TIME,
                    "rpc": "Update",
                    "rsp_code": "200",
                    "oper_diff": '-  "port": 80,\n+  "port": 443',
                }
            ],
        }

    def support_utility_reply(self, system: str) -> str | None:
        """Return exact, case-grounded evidence for the synthetic provider."""
        if PLAN_PROMPT in system:
            return json.dumps(
                {
                    "clues": [
                        {
                            "kind": "pool",
                            "name": "pool-demo",
                            "match": "exact",
                            "quote": "Origin pool pool-demo in namespace default",
                            "namespace": "default",
                        }
                    ],
                    "expectation": {
                        "resource": "pool-demo",
                        "field": "spec.port",
                        "value": "443",
                        "quote": "Expected pool-demo spec.port to be 443.",
                    },
                }
            )
        if SYNOPSIS_PROMPT in system:
            return (
                "Fixture response without a synopsis"
                if self.unavailable_synopsis
                else json.dumps({"synopsis": SYNOPSIS, "engineerReply": None})
            )
        return None

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Use the production request's purpose and the current turn's tool results."""
        system = json.dumps(body.get("system", ""))
        utility_reply = self.support_utility_reply(system)
        if utility_reply is not None:
            return message_events(body["model"], text=utility_reply)
        if (
            "Classify the JSON question for an F5 Distributed Cloud Support conversation"
            in system
        ):
            return message_events(body["model"], text='{"decision":"summarize"}')
        if self.turn.get("action", {}).get("write"):
            return message_events(
                body["model"], text="The ordinary router received the write request."
            )
        if self.order:
            messages = body["messages"]
            index = next(
                (
                    i
                    for i in reversed(range(len(messages)))
                    if self.turn["user"] in text_content(messages[i])
                ),
                -1,
            )
            if index < 0:
                return message_events(
                    body["model"], text="Fixture could not bind the active request."
                )
            used = {
                part.get("name")
                for message in messages[index + 1 :]
                for part in (
                    message["content"] if isinstance(message["content"], list) else []
                )
                if part.get("type") == "tool_use"
            }
            name = next(
                (candidate for candidate in self.order if candidate not in used), None
            )
            return message_events(
                body["model"],
                name=name,
                arguments={"category": "objects"}
                if name == "xcsh_quotas"
                else PARTS.get(name)
                if name is not None
                else None,
                text="Both requested reads are shown above.",
            )
        return super().provider_response(body)


class Audit:
    """Check Support through the private Herdr fixture."""

    def __init__(
        self, pane: Pane, fixture: SupportFixture, profile: pathlib.Path
    ) -> None:
        """Bind the pane to the journal and its wire fixture."""
        self.pane = pane
        self.fixture = fixture
        self.profile = profile
        self.checks: list[str] = []

    def wire(self) -> list[str]:
        """Return relevant request paths in wire order."""
        return [
            urlsplit(event["path"]).path
            if event["path"].startswith((COMMENTS, OPEN_COMMENTS))
            else event["path"]
            for event in self.fixture.events.requests
            if quota.quota_request(event)
        ]

    def turn(
        self,
        prompt: str,
        reads: list[str],
        names: tuple[str, ...],
        last_label: str,
        *,
        fallback: bool = False,
        live: bool = False,
    ) -> list[Json]:
        """Match a rendered turn to its journal, provider calls, and wire reads."""
        self.fixture.begin(
            "support", 0, {"user": prompt, "action": {"fixture": "normal"}}
        )
        self.fixture.order = names if fallback else ()
        start = len(self.wire())
        provider_start = len(self.fixture.events.provider)
        self.pane.submit(prompt)
        self.pane.wait(
            prompt + " done",
            lambda _: any(
                message.get("stopReason") == "stop"
                for message in quota.current_messages(self.profile, prompt)
            ),
        )
        messages = quota.current_messages(self.profile, prompt)
        results = [message for message in messages if message["role"] == "toolResult"]
        if tuple(result["toolName"] for result in results) != names:
            fail(f"{prompt}: result sequence")
        if self.wire()[start:] != reads:
            status = (
                (results[-1].get("details") or {}).get("analysis") or {}
                if results
                else {}
            )
            fail(f"{prompt}: {self.wire()[start:]} · {status.get('stage', '')}")
        # A short viewport can show identical results for consecutive turns.
        self.pane.see(f"{prompt}: rendered result", last_label)
        for result in results:
            if result["toolName"] != "xcsh_quotas":
                continue
            report = result.get("details") or {}
            if report.get("key") != "virtual_host.public" or not any(
                row["key"] == "virtual_host.public"
                and row["used"] == PUBLIC_USED
                and row["maximum"] == PUBLIC_LIMIT
                for row in report["rows"]
            ):
                fail(f"{prompt}: public virtual host counter")
        if not fallback:
            if messages[-1].get("content") != []:
                fail(f"{prompt}: extra answer")
            calls = self.fixture.events.provider[provider_start:]
            if not live and not all(
                any(
                    purpose in json.dumps(call.get("system", ""))
                    for purpose in (SYNOPSIS_PROMPT, PLAN_PROMPT)
                )
                for call in calls
            ):
                fail(f"{prompt}: unexpected model request")
        self.checks.append(prompt)
        return results

    def sidebar(
        self, utility: str = SCRIPTED_UTILITY, trace: pathlib.Path | None = None
    ) -> None:
        """Require the selected sidebar's terminal synopsis and its scoped request evidence."""
        before = self.pane.submit("/support")
        self.pane.see(
            "Support selector", "Support Tickets", "My Tickets", before=before
        )
        read_start = len(self.fixture.events.requests)
        provider_start = len(self.fixture.events.provider)
        before = self.pane.keys("enter")
        try:
            frame = self.pane.wait(
                "Completed sidebar synopsis",
                lambda view: (
                    "2 replies" in self.pane.visible_text(view)
                    and "Synopsis" in self.pane.visible_text(view)
                    and "Preparing synopsis" not in self.pane.visible_text(view)
                ),
                before=before,
            )
            synopsis = sidebar_synopsis(frame)
            self.chronology(frame, before)
            reads = self.fixture.events.requests[read_start:]
            if [urlsplit(event["path"]).path for event in reads] != [
                DETAIL,
                COMMENTS,
            ] or not all(
                event["method"] == "GET"
                and event["endpoint"] == "context-a"
                and event["credentialMatches"]
                and event["status"] == HTTPStatus.OK
                for event in reads
            ):
                fail("The sidebar did not issue the scoped case and comment reads")
            self.sidebar_request(utility, trace, provider_start)
            if SYNOPSIS_UNAVAILABLE in synopsis:
                fail(SYNOPSIS_UNAVAILABLE)
            grounded = (
                "certificate" in synopsis.lower()
                and re.search(
                    r"recover|verif|confirm|restore|restoration|succeed|resume",
                    synopsis,
                    re.IGNORECASE,
                )
                if trace
                else SYNOPSIS in synopsis
            )
            if not grounded:
                fail("The sidebar synopsis omitted the fixture's certificate recovery")
        finally:
            before = self.pane.keys("esc")
            self.pane.see(
                "Conversation sidebar closed",
                "Support Tickets",
                absent=("Recovery was verified",),
                before=before,
            )
            before = self.pane.keys("esc")
            self.pane.see(
                "Support picker closed", absent=("Support Tickets",), before=before
            )
        self.checks.append(
            "Support sidebar shows a grounded synopsis and chronological replies"
        )

    def sidebar_request(
        self, utility: str, trace: pathlib.Path | None, start: int
    ) -> None:
        """Match one completed utility call to the approved family."""
        calls = self.fixture.events.provider[start:]
        if trace is not None:
            timings = [
                event
                for line in (trace.read_text().splitlines() if trace.is_file() else [])
                if (event := json.loads(line))["type"] == "xcsh_support_synopsis"
            ]
            if (
                calls
                or len(timings) != 1
                or timings[0]["model"] != utility
                or timings[0]["stop"] != "stop"
            ):
                summary = [
                    (row["model"], row["stop"], row["usage"]["output"])
                    for row in timings
                ]
                fail(
                    f"Support utility request did not complete on {utility}: {summary}"
                )
        elif (
            len(calls) != 1
            or calls[0]["model"] != utility
            or SYNOPSIS_PROMPT not in json.dumps(calls[0].get("system", ""))
        ):
            fail("Expected one Support synopsis request on the selected utility model")

    def chronology(self, frame: str, before: str) -> None:
        """Check both replies in chronological order, scrolling on narrow terminals."""
        if "The test certificate" not in self.pane.visible_text(frame):
            before = self.pane.keys("down", "down", "down", "down")
        first = self.pane.see(
            "First sidebar reply", "The test certificate", before=before
        )
        visible = self.pane.visible_text(first)
        if "Recovery was verified" in visible:
            if visible.index("The test certificate") >= visible.index(
                "Recovery was verified"
            ):
                fail("Support replies were not chronological")
        else:
            before = self.pane.keys("end")
            self.pane.see("Later sidebar reply", "Recovery was verified", before=before)

    def support(self) -> None:
        """Verify list scopes, selector navigation, sidebar chronology, and follow-ups."""
        self.turn(
            "Summarize the ticket", [], ("xcsh_support",), "Enter its ticket number"
        )
        self.turn(
            "List my open tickets",
            [STANDARD],
            ("xcsh_support",),
            "01234568",
        )
        self.turn("List closed support tickets", [ADMIN], ("xcsh_support",), TICKET)
        self.fixture.unavailable_synopsis = True
        try:
            self.sidebar()
        except AcceptanceError as error:
            if str(error) != SYNOPSIS_UNAVAILABLE:
                raise
            self.checks.append(
                "The synopsis gate rejects an unavailable result with readable replies"
            )
        else:
            fail("The synopsis gate accepted an unavailable result")
        finally:
            self.fixture.unavailable_synopsis = False
        self.sidebar()
        self.turn(
            f"Summarize ticket {TICKET}",
            [DETAIL, COMMENTS],
            ("xcsh_support",),
            "documented recovery",
        )
        self.turn(
            "What was fixed?",
            [DETAIL, COMMENTS],
            ("xcsh_support",),
            "documented recovery",
        )

    def workflows(self, *, live: bool = False) -> None:
        """Exercise overview, branch references, configuration, and dependent quota reads."""
        support = ("xcsh_support",)
        overview = [ADMIN, DETAIL, COMMENTS, OPEN_DETAIL, OPEN_COMMENTS]
        self.turn(
            "Summarize the recent tickets", overview, support, "2 tickets", live=live
        )
        self.turn(
            "What did Support say about that case?",
            [],
            support,
            "Which Support case",
            live=live,
        )
        self.turn(
            "Open the second one.",
            [OPEN_DETAIL, OPEN_COMMENTS],
            support,
            "Open fixture request",
            live=live,
        )
        self.turn(
            "Open case " + TICKET, [DETAIL, COMMENTS], support, SUBJECT, live=live
        )
        self.turn(
            "What did Support say about that case",
            [DETAIL, COMMENTS],
            support,
            "Comment ID",
            live=live,
        )
        self.turn(
            FIX_VERIFICATION,
            [
                DETAIL,
                COMMENTS,
                "/api/web/namespaces/default",
                "/api/config/namespaces/default/origin_pools/pool-demo",
                AUDIT,
            ],
            support,
            "[audit-1-1]",
            live=live,
        )
        reads = [OPEN_DETAIL, OPEN_COMMENTS, quota.USAGE, quota.LIMITS]
        self.turn(
            VERIFY_QUOTA, reads, support, "meets the documented target", live=live
        )
        self.turn(
            "Verify the quotas were increased",
            reads,
            support,
            "meets the documented target",
            live=live,
        )
        for first, second, expected, names, result in (
            (
                "Summarize recent tickets",
                QUOTA_PROMPT,
                [*overview, quota.USAGE],
                ("xcsh_support", "xcsh_quotas"),
                "virtual_host.public",
            ),
            (
                QUOTA_PROMPT,
                "summarize recent tickets",
                [quota.USAGE, *overview],
                ("xcsh_quotas", "xcsh_support"),
                "2 tickets",
            ),
        ):
            self.turn(
                first.capitalize() + " and " + second,
                expected,
                names,
                result,
                live=live,
            )

    def mixed(self) -> None:
        """Verify both tool orders through prepared dispatch and the ordinary router."""
        for reverse in (False, True):
            texts = [SUPPORT_PROMPT, QUOTA_PROMPT]
            names = ["xcsh_support", "xcsh_quotas"]
            reads = [[DETAIL, COMMENTS], [quota.USAGE]]
            labels = ["documented recovery", "virtual_host.public"]
            if reverse:
                for sequence in (texts, names, reads, labels):
                    sequence.reverse()
            ordered = tuple(names)
            prompt = " and ".join(texts).capitalize()
            self.turn(
                prompt, [path for group in reads for path in group], ordered, labels[-1]
            )
            self.turn(
                (" and ".join(texts) + " based on the first result.").capitalize(),
                [path for group in reads for path in group],
                ordered,
                "Both requested reads",
                fallback=True,
            )
            ordinary_parts = [
                f"Look up ticket {TICKET} and tell me about the technical outcome",
                QUOTA_PROMPT,
            ]
            if reverse:
                ordinary_parts.reverse()
            ordinary_prompt = (
                ". Also ".join(part.capitalize() for part in ordinary_parts) + "."
            )
            self.turn(
                ordinary_prompt,
                [path for group in reads for path in group],
                ordered,
                "Both requested reads",
                fallback=True,
            )

    def failures(self) -> None:
        """Verify that a denied read preserves the other result and disclose missing replies."""
        self.fixture.denied = True
        results = self.turn(
            f"Summarize ticket {TICKET} and {QUOTA_PROMPT}.",
            [DETAIL, quota.USAGE],
            ("xcsh_support", "xcsh_quotas"),
            "virtual_host.public",
        )
        if not results[0].get("isError"):
            fail("The denied Support read was not marked as a failure")
        self.fixture.denied = False
        self.fixture.partial = True
        results = self.turn(
            f"Summarize ticket {TICKET}!",
            [DETAIL, COMMENTS],
            ("xcsh_support",),
            "coverage: unavailable",
        )
        if results[0]["details"]["coverage"] != "unavailable":
            fail('results[0]["details"]["coverage"] == "unavailable"')
        self.fixture.partial = False

    def writes(self) -> None:
        """Verify that Support writes stay outside prepared reads."""
        for write_prompt in (
            f"Summarize ticket {TICKET} and close that ticket",
            f"Show the public virtual host quota and close ticket {TICKET}",
        ):
            self.fixture.begin(
                "write",
                0,
                {"user": write_prompt, "action": {"fixture": "normal", "write": True}},
            )
            start = len(self.wire())
            before = self.pane.submit(write_prompt)
            self.pane.see(
                "Write routed normally", "ordinary router received", before=before
            )
            if self.wire()[start:] or any(
                message.get("role") == "toolResult"
                for message in quota.current_messages(self.profile, write_prompt)
            ):
                fail("A write entered prepared Support and quota dispatch")
            self.checks.append(write_prompt)

    def cancel_and_switch(self) -> None:
        """Cancel in-flight dispatch and verify reads under the destination profile."""
        self.fixture.hold = True
        self.fixture.order = ()
        cancel_prompt = f"Summarize ticket {TICKET} and {QUOTA_PROMPT}?"
        self.fixture.begin(
            "cancel", 0, {"user": cancel_prompt, "action": {"fixture": "normal"}}
        )
        start = len(self.wire())
        self.pane.submit(cancel_prompt)
        if not self.fixture.gates.gated.wait(10):
            fail("The Support detail request did not reach its cancellation gate")
        before = self.pane.keys("ctrl+c")
        self.pane.see(
            "Cancelled native turn", "The operation was aborted.", before=before
        )
        self.fixture.gates.release.set()
        if self.wire()[start:] != [DETAIL]:
            fail(f"Cancelled mixed turn request sequence {self.wire()[start:]}")
        events = len(self.fixture.events.requests)
        before = self.pane.submit(f"/context activate {quota.CONTEXT_B}")
        self.pane.wait(
            "second profile authenticated",
            lambda _: any(
                event["endpoint"] == "context-b"
                and event["credentialMatches"]
                and event["status"] == HTTPStatus.OK
                for event in self.fixture.events.requests[events:]
            ),
            before=before,
        )
        self.fixture.hold = False
        events = len(self.fixture.events.requests)
        self.turn(
            "List open support tickets.",
            [ADMIN],
            ("xcsh_support",),
            "01234568",
        )
        if not any(
            event["path"] == ADMIN
            and event["endpoint"] == "context-b"
            and event["credentialMatches"]
            and event["status"] == HTTPStatus.OK
            for event in self.fixture.events.requests[events:]
        ):
            fail("The new Support request did not use the second profile")
        self.checks.append("Cancel a mixed read and switch context")
        if any(
            event["method"] != "GET"
            and (event["method"], event["path"], event["status"])
            != ("POST", AUDIT, 200)
            for event in self.fixture.events.requests
        ):
            fail("The read-only run attempted a tenant write")


def select_family(pane: Pane, provider: str) -> str:
    """Apply the single configured provider or select its requested family."""
    query, label, utility = LIVE_FAMILIES[provider]
    selector = ("Model providers", "Model families", "Review model family")
    try:
        frame = pane.wait(
            "Startup model setup",
            lambda view: any(title in view for title in selector),
            timeout=20,
        )
    except TimeoutError:
        pane.see("Editor ready for model setup", "idle")
        pane.submit("/model")
        frame = pane.wait(
            "Configured model provider or family",
            lambda view: any(title in view for title in selector),
        )
    if "Model providers" in frame:
        pane.see("Configured provider", query, "Add Model Provider")
        before = pane.keys("enter")
        frame = pane.wait(
            "Provider qualification",
            lambda view: (
                "Model providers" not in view
                and (any(title in view for title in selector[1:]) or "idle" in view)
            ),
            before=before,
            timeout=90,
        )
    if "Model families" in frame or "Review model family" in frame:
        if "Search families" in frame:
            pane.text(query)
        pane.see("Qualified family", label, utility, "select family")
        before = pane.keys("enter")
        pane.see("Applied family", "idle", absent=selector, before=before)
    return utility


def start_installed(
    pane: Pane,
    root: pathlib.Path,
    project: pathlib.Path,
    env: dict[str, str],
    args: list[str],
    *,
    wait_for_editor: bool = True,
) -> None:
    """Launch the supplied, separately verified executable in the private mock tenant."""
    launcher = root / "launch-support"
    command = shlex.join(
        [
            "env",
            "-i",
            *(f"{key}={value}" for key, value in env.items()),
            args[0],
            "--cd",
            str(project),
            *args[1:],
        ]
    )
    launcher.write_text("#!/bin/sh\nexec " + command + "\n")
    launcher.chmod(0o700)
    herdr("pane", "run", pane.pane, shlex.quote(str(launcher)))
    if wait_for_editor:
        pane.see("Installed editor", "idle")


def in_pane(
    root: pathlib.Path,
    executable: pathlib.Path | None,
    provider: str | None,
    credential_db: pathlib.Path | None,
) -> None:
    """Run Support and mixed turns from an actual managed Herdr pane."""
    pane, tab = source_pane("Support source audit")
    tls = root / "tls"
    fixture = SupportFixture(
        root,
        RunOptions(
            executable or pathlib.Path("bun"),
            root,
            "deterministic",
            {"version": "Ubuntu source"},
            tls,
            None,
            shared_profiles=True,
        ),
    )
    checks: list[str] = []
    try:
        profile, project, env, args = quota.make_profile(
            root,
            fixture,
            executable or pathlib.Path("bun"),
            "deterministic",
            tls,
            None,
            scripted_family=provider is None,
        )
        configuration = profile / "config/agent/config.yml"
        config = json.loads(configuration.read_text())
        config.update(json.loads((root / "appearance.json").read_text()))
        trace = root / "routing.jsonl"
        if provider and credential_db:
            config["modelProviderAllowlist"] = [provider]
            agent = profile / "config/agent"
            stage_provider_credential(credential_db, agent / "agent.db", provider, ROOT)
            (agent / "models.yml").unlink()
            env.pop("ANTHROPIC_API_KEY")
            env["XCSH_ROUTING_BENCHMARK_TRACE"] = str(trace)
            args = args[: args.index("--provider")]
        write_json(configuration, config)
        args[args.index("--tools") + 1] = "xcsh_support,xcsh_quotas"
        if executable:
            start_installed(
                pane, root, project, env, args, wait_for_editor=provider is None
            )
        else:
            start_source(pane, project, env, args, wait_for_editor=provider is None)
        utility = select_family(pane, provider) if provider else SCRIPTED_UTILITY
        activate_fixture(pane, quota.CONTEXT_A, fixture.events.requests)

        audit = Audit(pane, fixture, profile)
        audit.checks = checks
        if provider:
            audit.sidebar(utility, trace)
            checks.append(f"Selected and observed one completed request on {utility}")
            audit.workflows(live=True)
        else:
            audit.support()
            audit.workflows()
            audit.mixed()
            audit.failures()
            audit.writes()
            audit.cancel_and_switch()
    except Exception as error:
        write_json(
            root / "result.json",
            {"error": str(error), "checks": checks, "last": pane.screen},
        )
        raise
    else:
        write_json(root / "result.json", {"checks": checks, "frames": len(pane.frames)})
    finally:
        fixture.gates.release.set()
        fixture.close()
        herdr("tab", "close", tab)


def main() -> int:
    """Run the supported terminal dimensions and print their acceptance counts."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inside", type=pathlib.Path, help=argparse.SUPPRESS)
    parser.add_argument("--size", action="append", default=[])
    parser.add_argument("--executable", type=lambda path: pathlib.Path(path).resolve())
    parser.add_argument("--family", choices=LIVE_FAMILIES)
    parser.add_argument(
        "--credential-db", type=lambda path: pathlib.Path(path).resolve()
    )
    args = parser.parse_args()
    if bool(args.family) != bool(args.credential_db):
        parser.error("--family and --credential-db are required together")
    if args.inside:
        in_pane(args.inside, args.executable, args.family, args.credential_db)
        return 0
    failed = False
    os.umask(0o077)
    forwarded: list[str] = []
    if args.executable:
        forwarded.extend(("--executable", str(args.executable)))
    if args.family:
        forwarded.extend(
            ("--family", args.family, "--credential-db", str(args.credential_db))
        )
    sizes = ["150x42"] if args.family else ["150x42", "100x30", "68x22", "90x17"]
    for size in args.size or sizes:
        columns, rows = map(int, size.split("x"))
        theme, symbols = (
            ("light", "ascii") if columns <= COMPACT_COLUMNS else ("dark", "unicode")
        )
        with tempfile.TemporaryDirectory(prefix="xcsh-support-herdr-") as temporary:
            report = run_session(
                pathlib.Path(temporary),
                columns,
                rows,
                theme,
                symbols,
                DRIVER,
                tuple(forwarded),
            )
        print(json.dumps({"size": size, **report}), flush=True)
        failed |= "error" in report
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
