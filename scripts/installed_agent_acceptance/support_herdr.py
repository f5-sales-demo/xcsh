"""Verify XC Support and mixed read routing with a private Herdr and loopback XC."""

from __future__ import annotations

import argparse
import json
import pathlib
import tempfile
from http import HTTPStatus
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from . import quota
from .common import Json, fail, text_content, write_json
from .herdr_session import (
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
SUBJECT = "Synthetic connection incident"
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
    "description": "Synthetic test requests failed the handshake.",
    "status": "STATUS_RESOLVED",
    "type": "TYPE_TECHNICAL_SUPPORT",
    "created_at": "2026-11-20T12:00:00Z",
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


class SupportFixture(quota.QuotaFixture):
    """Script Support evidence and route both requested reads through the provider on fallback."""

    order: tuple[str, ...] = ()
    denied = False
    partial = False
    hold = False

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
            active = {
                "name": "fixture-open",
                "get_spec": {
                    **SPEC,
                    "tp_id": "01234568",
                    "subject": "Open fixture request",
                    "status": "STATUS_OPEN",
                },
            }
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
        if route.startswith(COMMENTS + "?"):
            return (
                (503, {})
                if self.partial
                else (200, {"comments": REPLIES, "all_comments_returned": True})
            )
        return super().tenant_response(route)

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Use the production request's purpose and the current turn's tool results."""
        system = json.dumps(body.get("system", ""))
        if "Write a short Support case synopsis" in system:
            return message_events(
                body["model"],
                text=json.dumps({"synopsis": SYNOPSIS, "engineerReply": None}),
            )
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
            if event["path"].startswith(COMMENTS)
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
    ) -> list[Json]:
        """Match a rendered turn to its journal, provider calls, and wire reads."""
        self.fixture.begin(
            "support", 0, {"user": prompt, "action": {"fixture": "normal"}}
        )
        self.fixture.order = names if fallback else ()
        start = len(self.wire())
        provider_start = len(self.fixture.events.provider)
        before = self.pane.submit(prompt)
        self.pane.see(prompt, last_label, before=before)
        self.pane.wait(
            prompt + " done",
            lambda _: any(
                message.get("stopReason") == "stop"
                for message in quota.current_messages(self.profile, prompt)
            ),
            before=before,
        )
        messages = quota.current_messages(self.profile, prompt)
        results = [message for message in messages if message["role"] == "toolResult"]
        if tuple(result["toolName"] for result in results) != names:
            fail(f"{prompt}: result sequence")
        if self.wire()[start:] != reads:
            fail(f"{prompt}: {self.wire()[start:]}")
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
            if not all(
                "Write a short Support case synopsis"
                in json.dumps(call.get("system", ""))
                for call in calls
            ):
                fail(f"{prompt}: unexpected model request")
        self.checks.append(prompt)
        return results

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
        before = self.pane.submit("/support")
        self.pane.see(
            "Support selector", "Support Tickets", "My Tickets", before=before
        )
        before = self.pane.keys("enter")
        sidebar = self.pane.see("Conversation sidebar", "2 replies", before=before)
        if "The test certificate" not in self.pane.visible_text(sidebar):
            before = self.pane.keys("down", "down", "down", "down")
        first_reply = self.pane.see(
            "First sidebar reply", "The test certificate", before=before
        )
        visible = self.pane.visible_text(first_reply)
        if "Recovery was verified" in visible:
            if visible.index("The test certificate") >= visible.index(
                "Recovery was verified"
            ):
                fail("Support replies were not chronological")
        else:
            before = self.pane.keys("end")
            self.pane.see("Later sidebar reply", "Recovery was verified", before=before)
        self.checks.append("Support selector opens chronological sidebar replies")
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
        if any(event["method"] != "GET" for event in self.fixture.events.requests):
            fail("The read-only run attempted a tenant write")


def in_pane(root: pathlib.Path) -> None:
    """Run Support and mixed turns from an actual managed Herdr pane."""
    pane, tab = source_pane("Support source audit")
    tls = root / "tls"
    fixture = SupportFixture(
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
    checks: list[str] = []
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
        args[args.index("--tools") + 1] = "xcsh_support,xcsh_quotas"
        start_source(pane, project, env, args)
        activate_fixture(pane, quota.CONTEXT_A, fixture.events.requests)

        audit = Audit(pane, fixture, profile)
        audit.checks = checks
        audit.support()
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
    args = parser.parse_args()
    if args.inside:
        in_pane(args.inside)
        return 0
    failed = False
    for size in args.size or ["150x42", "100x30", "68x22", "90x17"]:
        columns, rows = map(int, size.split("x"))
        theme, symbols = (
            ("light", "ascii") if columns <= COMPACT_COLUMNS else ("dark", "unicode")
        )
        with tempfile.TemporaryDirectory(prefix="xcsh-support-herdr-") as temporary:
            report = run_session(
                pathlib.Path(temporary), columns, rows, theme, symbols, DRIVER
            )
        print(json.dumps({"size": size, **report}), flush=True)
        failed |= "error" in report
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
