# Test assertions and BaseHTTPRequestHandler method names are intentional.
# ruff: noqa: N802, PLR2004, PT018, S101, T201
"""Exercise delegated XC reads and listener selection in installed xcsh via Herdr."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import tempfile
import threading
import time
from hashlib import file_digest
from pathlib import Path
from typing import TYPE_CHECKING

from ai_assistant_herdr import (
    IMMUTABLE_PROFILE_VERSION,
    FixtureHandler,
    FixtureServer,
    capture,
    context_profile_version,
    executable_version,
    fixture_selectors,
    herdr,
    pane_geometry,
    screen,
    visible_text,
    wait_for,
    write_fixture_profile,
)
from xcsh_release_herdr import (
    FIXTURE_MODEL,
    journal,
    launch,
    message_text,
    send,
    server_event,
)

if TYPE_CHECKING:
    from collections.abc import Callable

OPERATING_PROFILE_ID = "10000000-0000-4000-8000-000000000002"
MANAGED_PROFILE_ID = "10000000-0000-4000-8000-000000000003"
MANAGED = "/managed_tenant/fixture-managed"
NAMES = "/api/web/namespaces"
LB = "/api/config/namespaces/example-lab/http_loadbalancers/shop"
POOL = "/api/config/namespaces/example-lab/origin_pools/backend"
SCENARIOS = {
    "Switch to the managed tenant and list its namespaces.": [
        ("xcsh_context", {"action": "activate", "name": MANAGED_PROFILE_ID}),
        (
            "xcsh_api",
            {"method": "GET", "path": NAMES, "contextName": MANAGED_PROFILE_ID},
        ),
    ],
    "Check the fixture redirect.": [
        (
            "xcsh_api",
            {
                "method": "GET",
                "path": "/api/web/redirect",
                "contextName": MANAGED_PROFILE_ID,
            },
        ),
    ],
    "Check a requested different managed scope.": [
        ("xcsh_api", {"method": "GET", "path": "/managed_tenant/other" + NAMES}),
    ],
    "Read the mixed-outcome fixture batch.": [
        (
            "xcsh_api",
            {
                "method": "GET",
                "expandDiscovery": False,
                "paths": [
                    "/api/config/namespaces/example-lab/app_firewalls",
                    "/api/config/namespaces/example-lab/http_loadbalancers",
                ],
            },
        ),
    ],
    "Is shop PQC-ready?": [
        ("tls_audit", {"loadBalancer": "shop", "verifyListener": True}),
    ],
}


class WorkflowHandler(FixtureHandler):
    """Serve synthetic XC APIs and deterministic, read-only tool turns."""

    def handle(self) -> None:
        """TLS-only probes may close their connection before sending HTTP."""
        with contextlib.suppress(ConnectionResetError):
            super().handle()

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        """Record and serve one synthetic XC API read."""
        server = self.server
        path = self.path
        with server.lock:
            server.gets.append(path)
        body: dict[str, object] = {}
        status = 200
        if path == NAMES:
            body = {"items": [{"name": "example-lab", "tenant": "operator"}]}
        elif path == MANAGED + NAMES:
            body = {
                "items": [
                    {"name": "example-lab", "tenant": "fixture-managed-id"},
                    {"name": "managed-only", "tenant": "fixture-managed-id"},
                ]
            }
        elif path == MANAGED + "/api/web/redirect":
            self.send_response(302)
            self.send_header("Location", server.url + "/escaped")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        elif path == MANAGED + "/api/config/namespaces/example-lab/app_firewalls":
            body = {
                "items": [
                    {
                        "name": "managed-card",
                        "namespace": "example-lab",
                        "disabled": False,
                        "count": 0,
                    }
                ]
            }
        elif (
            path
            == MANAGED + "/api/config/namespaces/example-lab/app_firewalls/managed-card"
        ):
            body = {
                "metadata": {"name": "managed-card", "namespace": "example-lab"},
                "spec": {"disabled": False, "count": 0},
            }
        elif path == MANAGED + "/api/config/namespaces/example-lab/http_loadbalancers":
            status = 403
        elif path == LB:
            ref = {
                "pool": {"namespace": "example-lab", "name": "backend"},
                "weight": 1,
                "priority": 1,
            }
            body = {
                "metadata": {"name": "shop", "namespace": "example-lab"},
                "system_metadata": {"tenant": "operator"},
                "spec": {
                    "domains": ["localhost", "127.0.0.1"],
                    "https_auto_cert": {
                        "port": server.server_port,
                        "tls_config": {"default_security": {}},
                        "no_mtls": {},
                    },
                    "advertise_on_public_default_vip": {},
                    "default_route_pools": [ref, ref],
                },
            }
        elif path == POOL:
            body = {
                "spec": {
                    "use_tls": {
                        "skip_server_verification": {},
                        "no_mtls": {},
                        "disable_sni": {},
                    }
                }
            }
        else:
            status = 404
        self.reply(status, json.dumps(body).encode())

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        """Return the next tool call or the fixture's completion marker."""
        if self.path != "/v1/responses":
            self.reply(404, b"{}")
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        names = [
            part["text"]
            for item in body["input"]
            if item.get("role") == "user"
            for part in item["content"]
            if part.get("type") == "input_text"
        ]
        with self.server.lock:
            fixture = self.server
            prompt = next(
                (prompt for prompt in reversed(names) if prompt in fixture.scenarios),
                None,
            )
            if prompt != fixture.current:
                fixture.current = prompt
                fixture.round = 0
            step = fixture.round
            fixture.round += 1
            fixture.posts.append((self.path, body))
            index = len(fixture.posts)
        actions = fixture.scenarios.get(prompt, ())
        if step < len(actions):
            tool, args = actions[step]
            if (
                tool == "xcsh_context"
                and fixture.profile_version == IMMUTABLE_PROFILE_VERSION
            ):
                args = {
                    "action": args["action"],
                    "selector": fixture.selectors[args["name"]],
                }
            item = {
                "type": "function_call",
                "id": f"fc_{index}",
                "call_id": f"call_{index}",
                "name": tool,
                "arguments": "",
            }
            events = [
                server_event("response.output_item.added", output_index=0, item=item),
                server_event(
                    "response.output_item.done",
                    output_index=0,
                    item={**item, "arguments": json.dumps(args)},
                ),
            ]
        else:
            item = {
                "type": "message",
                "id": f"msg_{index}",
                "role": "assistant",
                "content": [],
            }
            events = [
                server_event("response.output_item.added", output_index=0, item=item),
                server_event(
                    "response.content_part.added",
                    output_index=0,
                    content_index=0,
                    part={"type": "output_text", "text": ""},
                ),
                server_event(
                    "response.output_text.delta",
                    output_index=0,
                    content_index=0,
                    delta=f"Fixture turn {index} complete",
                ),
            ]
        response = b"".join(events) + server_event(
            "response.completed",
            response={"id": f"resp_{index}", "status": "completed", "output": []},
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        with contextlib.suppress(OSError):
            self.wfile.write(response)


def last_context(root: Path) -> str | None:
    """Read the final applied context from the isolated journal."""
    entries = [
        obj
        for path in (root / "sessions").glob("*.jsonl")
        for line in path.read_text().splitlines()
        if (obj := json.loads(line)).get("type") == "context_change"
    ]
    return entries[-1]["contextName"] if entries else None


def exercise_turn(
    pane: str,
    root: Path,
    gets: list[str],
    prompt: str,
    expected_tools: int,
    event: Callable[[dict], None],
) -> int:
    """Submit one fixture turn and verify its journal, requests, and presentation."""
    if prompt == "Is shop PQC-ready?":
        send(pane, "/context -")
        time.sleep(0.3)
        if "Review context" in screen(pane):
            herdr("pane", "send-keys", pane, "right", "enter")
        wait_for(
            lambda: (
                last_context(root) == OPERATING_PROFILE_ID
                and "127:example-lab" in screen(pane)
            ),
            8,
            "previous context absent",
        )
        capture(event, pane, "previous-context", "settled")
    start = len(journal(root))
    first = len(gets)
    capture(event, pane, prompt, "composer")
    send(pane, prompt)

    def finished() -> bool:
        return any(
            item["role"] == "assistant" and "Fixture turn " in message_text(item)
            for item in journal(root)[start:]
        )

    wait_for(finished, 40, "fixture tool turn did not settle")
    entries = journal(root)[start:]
    tool = [item for item in entries if item["role"] == "toolResult"]
    requests = gets[first:]
    capture(event, pane, prompt, "settled", gets=requests, tool=tool)
    assert len(tool) == expected_tools, (prompt, len(tool))
    if prompt.startswith("Switch"):
        assert not tool[-1]["isError"], "managed namespace read returned an error"
        assert len(requests) >= 2 and set(requests) == {MANAGED + NAMES}, requests
        assert tool[-1]["details"]["scope"]["tenant"] == "fixture-managed"
        assert "managed-only" in screen(pane), tool
    elif "redirect" in prompt:
        assert requests.count(MANAGED + "/api/web/redirect") == 1 and set(requests) <= {
            MANAGED + NAMES,
            MANAGED + "/api/web/redirect",
        }, requests
        assert tool[-1]["isError"]
    elif "different managed" in prompt:
        assert requests == [], requests
        assert tool[-1]["isError"]
    elif "mixed-outcome" in prompt:
        assert sorted(requests) == sorted(
            [
                MANAGED + "/api/config/namespaces/example-lab/" + collection
                for collection in (
                    "app_firewalls",
                    "http_loadbalancers",
                    "app_firewalls/managed-card",
                )
            ]
        ), requests
        details = tool[-1]["details"]
        assert details["status"] == 207
        assert details["batchSuccessCount"] == 1
        assert sorted(outcome["status"] for outcome in details["batchOutcomes"]) == [
            200,
            403,
        ]
        assert (
            details["batchExternalVisibleItems"]
            == details["batchUnknownScopeItems"]
            == 0
        )
        assert all(
            s in visible_text(screen(pane))
            for s in ("207 [1/2 ok]", "Tenant fixture-managed", "403")
        )
    elif prompt.startswith("Is shop"):
        assert requests == [LB, POOL], requests
        assert "Which concrete HTTPS URL" in tool[-1].get("details", {}).get(
            "clarification", ""
        )
    else:
        assert LB not in requests, requests
        assert tool[-1].get("details", {}).get("live"), tool
    return len(requests)


def write_contexts(root: Path, endpoint: str, profile_version: int) -> None:
    """Set up the operating and delegated contexts in the isolated profile."""
    directory = root / "config/xcsh/contexts"
    fields: dict[str, object] = {
        "apiUrl": endpoint,
        "apiToken": "fixture-only",
        "defaultNamespace": "example-lab",
    }
    write_fixture_profile(directory, OPERATING_PROFILE_ID, profile_version, fields)
    write_fixture_profile(
        directory,
        MANAGED_PROFILE_ID,
        profile_version,
        {
            **fields,
            "delegatedTenant": {
                "routeName": "fixture-managed",
                "tenantId": "fixture-managed-id",
            },
        },
    )


def run(width: str, evidence: Path, executable: Path) -> None:
    """Drive the protected-read fixture in a single sibling pane."""
    fd = os.open(evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with (
        tempfile.TemporaryDirectory(prefix="xcsh-context-herdr-") as tmp,
        os.fdopen(fd, "w", encoding="utf-8") as output,
    ):
        root = Path(tmp)

        def event(value: dict) -> None:
            output.write(json.dumps(value, ensure_ascii=False) + "\n")
            output.flush()

        (root / ".zshrc").write_text('print "fixture shell ready"\n')
        with FixtureServer(root, handler=WorkflowHandler) as fixture:
            fixture.gets = []
            fixture.current = None
            fixture.round = 0
            listener = f"https://127.0.0.1:{fixture.server_port}"
            listener_prompt = f"Verify {listener}."
            fixture.scenarios = {
                **SCENARIOS,
                listener_prompt: [
                    ("tls_audit", {"loadBalancer": "shop", "endpoint": listener})
                ],
            }
            profile_version = context_profile_version(executable_version(executable))
            fixture.profile_version = profile_version
            write_contexts(root, fixture.url, profile_version)
            fixture.selectors = fixture_selectors(
                executable,
                root,
                profile_version,
                (OPERATING_PROFILE_ID, MANAGED_PROFILE_ID),
            )
            thread = threading.Thread(target=fixture.serve_forever, daemon=True)
            thread.start()
            pane = json.loads(
                herdr(
                    "pane",
                    "split",
                    "--current",
                    "--direction",
                    width,
                    "--no-focus",
                    "--cwd",
                    tmp,
                    "--env",
                    f"ZDOTDIR={tmp}",
                )
            )["result"]["pane"]["pane_id"]
            try:
                with executable.open("rb") as binary:
                    digest = file_digest(binary, "sha256").hexdigest()
                event({"stage": "artifact", "sha256": digest, **pane_geometry(pane)})
                wait_for(
                    lambda: "fixture shell ready" in screen(pane),
                    8,
                    "fixture shell did not start",
                )
                launch(
                    pane,
                    executable,
                    root,
                    FIXTURE_MODEL,
                    fixture,
                    session_flags=(
                        "--tools=xcsh_context,xcsh_api,tls_audit",
                        f"--context={fixture.selectors[OPERATING_PROFILE_ID]}",
                    ),
                )
                wait_for(
                    lambda: "GPT-5" in screen(pane) and "idle" in screen(pane),
                    20,
                    "fixture model did not start",
                )
                for prompt, actions in fixture.scenarios.items():
                    count = exercise_turn(
                        pane, root, fixture.gets, prompt, len(actions), event
                    )
                    print("PASS", width, prompt, "requests", count, flush=True)
            except AssertionError as error:
                capture(event, pane, "workflow", "failure", error=str(error))
                raise
            finally:
                herdr("pane", "close", pane)
                fixture.shutdown()
                thread.join(5)


def main() -> None:
    """Select the verified installed executable and keep focus on the caller."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--direction", choices=("right", "down"), default="right")
    parser.add_argument("--evidence", required=True, type=Path)
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from an authorized Herdr pane.")
    run(args.direction, args.evidence, args.executable.absolute())


if __name__ == "__main__":
    main()
