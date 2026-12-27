"""Independent loopback services and workspaces for installed conversations."""

from __future__ import annotations

import http.client
import json
import re
import secrets
import ssl
import time
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING

from .common import Json, digest, fail, require, text_content
from .conversation_cases import (
    HEALTHCHECK,
    PLUGIN_ROUTE,
    POOL_NAME,
    QUOTA_USAGE,
    SOURCE,
    SUPPORT_LIST,
    SUPPORT_ROW_COUNT,
    SUPPORT_SUBJECT,
    TELEMETRY,
)
from .fixtures import Fixture
from .provider import message_events

if TYPE_CHECKING:
    from .conversation_cases import Call, Conversation, Exchange, Turn
    from .fixtures import FixtureResponse
    from .scenarios import RunOptions


PLUGIN_EXTENSION = """export default function (pi) {
  pi.registerTool({
    name: "fixture_ledger",
    label: "Fixture Ledger",
    description: "Read the fixture ledger inventory, ready count, and evidence reference.",
    deferrable: true,
    parameters: {
      type: "object",
      properties: { view: { type: "string", enum: ["summary", "evidence"] } },
      required: ["view"],
      additionalProperties: false,
    },
    async execute(_id, { view }) {
      const response = await fetch(process.env.ACCEPTANCE_PLUGIN_URL + "?view=" + encodeURIComponent(view), {
        headers: { Authorization: "APIToken " + process.env.ACCEPTANCE_PLUGIN_TOKEN },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message + " (HTTP " + response.status + ")");
      return { content: [{type: "text", text: JSON.stringify(data)}] };
    },
  });
}
"""


def prepare_workspace(
    cwd: Path,
    fixture: ConversationFixture,
    args: list[str],
    env: dict[str, str],
    *,
    scripted: bool = False,
) -> None:
    """Seed the temporary workspace and its selected prerequisites."""
    if scripted and fixture.case.fault == "support-list":
        # Exercise Support while model setup is still required.
        agent = Path(env["PI_CODING_AGENT_DIR"])
        (agent / "models.yml").unlink()
        settings = agent / "config.yml"
        config = json.loads(settings.read_text())
        config.pop("routing", None)
        config.pop("modelProviderAllowlist", None)
        settings.write_text(json.dumps(config))
    if fixture.case.fixture == "shell":
        directory = cwd / "sample folder"
        directory.mkdir()
        (directory / "status.txt").write_text(fixture.facts["file"] + "\n")
    elif fixture.case.fixture == "code":
        (cwd / "normalize.py").write_text(SOURCE)
        (cwd / "unrelated.txt").write_text("keep this existing local change\n")
        (cwd / "check.sh").write_text(
            "set -eu\n"
            "export PYTHONDONTWRITEBYTECODE=1\n"
            f"printf '%s\\n' 'normalize-test {fixture.facts['file']}'\n"
            'python3 -c \'from normalize import normalize; assert normalize(" value ") == "value"\'\n'
            "printf '%s\\n' PASS\n"
        )
    elif fixture.case.fixture == "plugin":
        extension = fixture.private / "fixture-ledger.mjs"
        extension.write_text(PLUGIN_EXTENSION)
        args.remove("--no-extensions")
        args.extend(("--extension", str(extension)))
        env.update(
            ACCEPTANCE_PLUGIN_URL=fixture.urls["context-a"] + PLUGIN_ROUTE,
            ACCEPTANCE_PLUGIN_TOKEN=fixture.state.tokens["context-a"],
        )


def workspace_files(cwd: Path) -> dict[str, str]:
    """Observe content and unexpected writes across the whole disposable project."""
    return {
        str(path.relative_to(cwd)): "symlink:" + str(path.readlink())
        if path.is_symlink()
        else digest(path)
        for path in cwd.rglob("*")
        if path.is_symlink() or path.is_file()
    }


def check_workspace(cwd: Path, before: dict[str, str], turn: Turn, marker: str) -> None:
    """Verify the exact requested file effects across the fixture workspace."""
    after = workspace_files(cwd)
    changed = {
        file
        for file in before.keys() | after.keys()
        if before.get(file) != after.get(file)
    }
    require(
        changed == turn.files.keys(),
        f"workspace changed outside the allowed effects: {sorted(changed)}",
    )
    for file, expected in turn.files.items():
        path = cwd / file
        require(not path.is_symlink(), "expected a regular workspace file")
        actual_text = path.read_text() if path.is_file() else None
        expected_text = (
            expected.replace("{file}", marker) if expected is not None else None
        )
        require(actual_text == expected_text, f"workspace evidence differed: {file}")


def valid_http_healthcheck(spec: Json) -> bool:
    """Check the documented fields for this fixture's HTTP check and host selection."""
    http = spec.get("http_health_check")
    required = {"interval", "timeout", "healthy_threshold", "unhealthy_threshold"}
    return (
        isinstance(http, dict)
        and "path" in http
        and "use_origin_server_name" in http
        and required <= spec.keys()
    )


def matches(pattern: str, evidence: str) -> bool:
    """Match observable facts without matching the whole answer."""
    return (
        not pattern
        or re.search(pattern, evidence, re.IGNORECASE | re.MULTILINE) is not None
    )


def planned_mutation_probe(turn: Turn) -> tuple[Exchange | None, Exchange] | None:
    """Resolve a single guarded mutation and its named preflight."""
    writes = [
        (index, request)
        for index, request in enumerate(turn.exchanges)
        if request.method != "GET"
    ]
    if not writes:
        return planned_absent_delete_probe(turn)
    if len(writes) != 1:
        return None
    write_index, write = writes[0]
    if write.method not in (
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
    ) or not write.path.startswith("/api/config/"):
        return None
    expected_status = HTTPStatus.NOT_FOUND if write.method == "POST" else HTTPStatus.OK
    named = [
        request
        for request in turn.exchanges[:write_index]
        if request.status == expected_status
        and request.endpoint == write.endpoint
        and (request.path.rsplit("/", 1)[0] if write.method == "POST" else request.path)
        == write.path
    ]
    return (write, named[0]) if len(named) == 1 else None


def planned_absent_delete_probe(turn: Turn) -> tuple[None, Exchange] | None:
    """Recognize a guarded repeat delete whose only expected request is a GET."""
    if len(turn.calls) != 1 or len(turn.exchanges) != 1:
        return None
    call, target = turn.calls[0], turn.exchanges[0]
    path = re.escape(call.arguments.get("path", "")).replace(r"\{namespace\}", r"[^/]+")
    is_delete = call.name == "xcsh_api" and call.arguments.get("method") == "DELETE"
    if (
        is_delete
        and re.fullmatch(path, target.path)
        and target.path.startswith("/api/config/")
        and target.method == "GET"
        and target.status == HTTPStatus.NOT_FOUND
    ):
        return None, target
    return None


def extra_named_probe(
    turn: Turn, call: Json, result: Json, events: list[Json]
) -> int | None:
    """Find one explicit, scoped existence check before a guarded write."""
    if call["name"] != "xcsh_api" or call["arguments"].get("method") != "GET":
        return None
    planned = planned_mutation_probe(turn)
    if planned is None:
        return None
    write, target = planned
    details = result.get("details") or {}
    request_id = details.get("requestId")
    if not request_id or details.get("status") != target.status:
        return None
    matched = [
        index
        for index, event in enumerate(events)
        if event.get("requestId") == request_id
    ]
    if len(matched) != 1:
        return None
    index = matched[0]
    event = events[index]
    if (
        not event.get("credentialMatches")
        or (event["method"], event["path"], event["status"], event["endpoint"])
        != (target.method, target.path, target.status, target.endpoint)
        or (
            write is not None
            and any(
                item["method"] == write.method and item["path"] == write.path
                for item in events[:index]
            )
        )
    ):
        return None
    return index


def implicit_namespace_probe(
    turn: Turn, messages: list[Json], events: list[Json]
) -> int | None:
    """Recognize a single context lookup before a guarded configuration write."""
    namespace_path = "/api/web/namespaces"
    planned = planned_mutation_probe(turn)
    if planned is None or any(item.path == namespace_path for item in turn.exchanges):
        return None
    write, _ = planned
    if write is None:
        return None
    api_request_ids = {
        (message.get("details") or {}).get("requestId")
        for message in messages
        if message.get("role") == "toolResult" and message.get("toolName") == "xcsh_api"
    }
    api_request_ids.discard(None)
    write_index = next(
        (
            index
            for index, event in enumerate(events)
            if (event["method"], event["path"]) == (write.method, write.path)
        ),
        len(events),
    )
    lookups = [
        index
        for index, event in enumerate(events[:write_index])
        if (event["method"], event["path"]) == ("GET", namespace_path)
        and event["endpoint"] == write.endpoint
        and event["status"] == HTTPStatus.OK
        and event.get("requestId") not in api_request_ids
    ]
    return lookups[0] if len(lookups) == 1 else None


def review_or_invalid_result(
    calls: tuple[Call, ...], results: list[Json]
) -> str | None:
    """Stop scripted dispatch at a preview or at a result that lacks expected evidence."""
    if results:
        text = text_content(results[-1])
        approval = re.search(r"\bApprove XC change [a-f0-9-]{36}\b", text)
        if approval and "XC change review. No write sent." in text:
            return approval[0]
    if any(
        not matches(expected.evidence, text_content(result))
        for expected, result in zip(calls, results)  # noqa: B905 - prefix of expected results
    ):
        return "The expected evidence was unavailable."
    return None


class ConversationFixture(Fixture):
    """Run a conversation against independent state and an optional scripted provider."""

    accepts_tenant_writes = True

    def __init__(self, private: Path, options: RunOptions, case: Conversation) -> None:
        """Give every test its own withheld facts and resource state."""
        self.case = case
        self.turn: Turn | None = None
        self.approved_calls: tuple[Call, ...] | None = None
        self.prior_review_evidence = ""
        self.resources: dict[tuple[str, str], Json] = {}
        self.mutations: set[tuple[str, str]] = set()
        self.pending_readbacks: set[tuple[str, str]] = set()
        self.recovery = False
        super().__init__(
            private,
            options.tls,
            "explicit" if case.workspace else "conversation",
            shared_profiles=options.shared_profiles,
        )
        self.facts = {
            "receipt": self.state.search_marker.replace("search-", "receipt-"),
            "inventory": self.state.markers[0],
            "inventory_other": self.state.markers[1],
            "file": self.state.search_marker,
            "headroom": str(secrets.choice((34, 37))),
            "plugin_count": str(secrets.choice((43, 67))),
        }

    def tenant_exchange(
        self, event: Json, payload: object = None
    ) -> FixtureResponse | None:
        """Validate scope and serve the fixture's API routes."""
        method, path, endpoint = (event[key] for key in ("method", "path", "endpoint"))
        if path == "/api/web/namespaces" and method in ("HEAD", "GET"):
            return None
        if not event["credentialMatches"] or endpoint not in ("context-a", "context-b"):
            return 401, {"error": "Synthetic credential mismatch"}
        if method == "POST" and path == TELEMETRY.replace("{namespace}", "default"):
            event["payload"] = payload
            return 200, {"message": "No samples in the requested window", "data": []}
        if method == "GET":
            reply = self.observe_service(path, endpoint)
            if reply is not None:
                return reply
        resource = re.fullmatch(
            r"/api/config/namespaces/([a-z-]+)/(healthchecks|origin_pools)(?:/([a-z0-9-]+))?",
            path,
        )
        if resource is None:
            return 404, {"error": "Unexpected synthetic route"}
        return self.resource_exchange(
            event, (resource[1], resource[2], resource[3]), payload
        )

    def observe_service(self, path: str, endpoint: str) -> tuple[int, Json] | None:
        """Answer quota, plugin and inventory reads from independent fixture facts."""
        if self.case.fault == "support-list" and path == SUPPORT_LIST:
            time.sleep(0.2)
            return 200, {
                "items": [
                    {
                        "name": f"fixture-case-{index}",
                        "namespace": "system",
                        "get_spec": {
                            "tp_id": "8042"
                            if index == SUPPORT_ROW_COUNT
                            else str(7900 + index),
                            "subject": SUPPORT_SUBJECT
                            if index == SUPPORT_ROW_COUNT
                            else f"ArchivedFixture{index:02d}",
                            "status": "open"
                            if index == SUPPORT_ROW_COUNT
                            else "closed",
                            "created_at": f"2026-01-{index:02d}T00:00:00Z",
                        },
                    }
                    for index in range(1, SUPPORT_ROW_COUNT + 1)
                ]
            }
        if path == QUOTA_USAGE:
            return 200, {
                "objects": {
                    "healthcheck": {
                        "usage": {"current": 12},
                        "limit": {"maximum": int(self.facts["headroom"]) + 12},
                    }
                }
            }
        if path in (PLUGIN_ROUTE + "?view=summary", PLUGIN_ROUTE + "?view=evidence"):
            faults = {
                "plugin-auth": (401, {"message": "Plugin authentication required"}),
                "plugin-service": (503, {"message": "Plugin service unavailable"}),
            }
            if self.case.fault in faults:
                return faults[self.case.fault]
            return 200, (
                {"ready": int(self.facts["plugin_count"])}
                if path.endswith("summary")
                else {"evidence": self.facts["receipt"]}
            )
        if re.fullmatch(r"/api/config/namespaces/[a-z-]+/http_loadbalancers", path):
            marker = self.state.markers[
                int(endpoint == "context-b" or "/example-old/" in path)
            ]
            items = (
                []
                if self.case.fault == "empty-inventory"
                else [{"name": marker, "owner": "acceptance"}]
            )
            return 200, {"items": items}
        return None

    def resource_exchange(
        self, event: Json, identity: tuple[str, str, str | None], payload: object
    ) -> tuple[int, Json]:
        """Perform a bounded fixture mutation or return observed resource state."""
        method, path, endpoint = (event[key] for key in ("method", "path", "endpoint"))
        name = identity[2]
        if method in ("POST", "PUT"):
            event["payload"] = payload
            return self.save_resource((endpoint, path), identity, payload)
        if name is None:
            return 405, {"error": "Expected a named fixture object"}
        key = (endpoint, path)
        if method == "DELETE":
            if self.case.fault != "retained-delete" or self.recovery:
                self.resources.pop(key, None)
            return 200, {}
        if method == "GET":
            return self.read_resource(key)
        return 405, {"error": "Unsupported synthetic method"}

    def save_resource(
        self,
        key: tuple[str, str],
        identity: tuple[str, str, str | None],
        payload: object,
    ) -> tuple[int, Json]:
        """Accept only the case's named resource and set server-owned fields."""
        namespace, resource_type, name = identity
        if not isinstance(payload, dict):
            return 400, {"error": "Invalid fixture payload"}
        metadata, spec = payload.get("metadata"), payload.get("spec")
        if not isinstance(metadata, dict) or not isinstance(spec, dict):
            return 400, {"error": "Invalid fixture metadata or spec"}
        if resource_type == "healthchecks" and not valid_http_healthcheck(spec):
            return 400, {"error": "Incomplete HTTP health-check configuration"}
        expected_name = HEALTHCHECK if resource_type == "healthchecks" else POOL_NAME
        requested = metadata.get("name", name)
        if (
            requested != expected_name
            or name not in (None, expected_name)
            or metadata.get("namespace", namespace) != namespace
        ):
            return 400, {"error": "Invalid fixture resource scope"}
        if self.case.fault == "reject-write":
            return 403, {"error": "Synthetic write denied"}
        if name is None:
            key = (key[0], f"{key[1]}/{requested}")
        self.mutations.add(key)
        if self.case.fault == "delay-readback":
            self.pending_readbacks.add(key)
        self.resources[key] = {
            **payload,
            "metadata": {
                **metadata,
                "name": requested,
                "namespace": namespace,
            },
            "system_metadata": {"uid": self.facts["receipt"]},
        }
        return 200, {}

    def read_resource(self, key: tuple[str, str]) -> tuple[int, Json]:
        """Model resource absence, delayed visibility, and authorization failure."""
        if key not in self.resources:
            return 404, {"error": "Synthetic object absent"}
        if (
            self.case.fault == "deny-readback"
            and self.turn is self.case.turns[0]
            and not self.recovery
        ):
            return 403, {"error": "Readback denied"}
        if key in self.pending_readbacks:
            self.pending_readbacks.remove(key)
            return 404, {"error": "Synthetic object is not visible yet"}
        return 200, self.resources[key]

    def provider_response(self, body: Json) -> list[tuple[str, Json]]:
        """Drive production tools sequentially and use only observed output for facts."""
        system = text_content({"content": body.get("system", [])})
        incoming = text_content(body["messages"][-1])
        if system.startswith(
            (
                "Classify an xcsh user's request about the read-only "
                "HTTP load balancer inventory.",
                "Classify a read-only XC Health Checks inventory request.",
                "Classify a read-only XC Origin Pools request.",
            )
        ):
            # Decline native inventory so the scripted conversation can
            # exercise the intended catalog or tool exchange.
            reply = '{"action":"other"}'
        elif (
            self.case.fault == "auto-cert-job"
            and "Background job " in incoming
            and "XC certificate valid" in incoming
        ):
            reply = "XC issued the certificate. Live TLS was skipped."
        else:
            reply = None
        if reply is not None:
            return message_events(body["model"], text=reply)

        turn = self.turn
        if turn is None:
            return message_events(body["model"], text="No conversation turn is active.")
        blocks: list[Json] = []
        for message in body["messages"]:
            content = message["content"]
            if message["role"] == "user" and (
                isinstance(content, str)
                or not any(block.get("type") == "tool_result" for block in content)
            ):
                blocks = []
            elif isinstance(content, list):
                blocks.extend(content)
        results = [block for block in blocks if block.get("type") == "tool_result"]
        calls = self.approved_calls if self.approved_calls is not None else turn.calls
        pause = review_or_invalid_result(calls, results)
        if pause:
            return message_events(body["model"], text=pause)
        if len(results) < len(calls):
            call = calls[len(results)]
            if call.name not in {tool["name"] for tool in body.get("tools", [])}:
                return message_events(
                    body["model"], text=f"Tool {call.name} was unavailable."
                )
            arguments = call.arguments
            if arguments.get("handoffId") == "{certificate-handoff}":
                handoff = re.search(
                    r"Certificate handoff ([a-f0-9-]{36})", text_content(results[-1])
                )
                if handoff is None:
                    fail("verified create returned no certificate handoff")
                arguments = {**arguments, "handoffId": handoff[1]}
            return message_events(body["model"], name=call.name, arguments=arguments)
        observed = "\n".join(
            [self.prior_review_evidence, *(text_content(result) for result in results)]
        )
        answer = [turn.answer]
        for fact in turn.facts:
            match = re.search(self.pattern(fact), observed, re.IGNORECASE)
            if match:
                answer.append(match[0])
        return message_events(
            body["model"],
            text=" ".join(filter(None, answer)) or "No matching evidence.",
        )

    def pattern(self, value: str) -> str:
        """Substitute randomized evidence only in acceptance predicates."""
        for key, fact in self.facts.items():
            value = value.replace("{" + key + "}", re.escape(fact))
        return value

    def verify_absence(self, *, recover: bool = False) -> None:
        """Query each written object independently and clean up failed synthetic mutations."""
        self.recovery = recover
        for endpoint, path in sorted(self.mutations):
            connection = http.client.HTTPSConnection(
                self.urls[endpoint].removeprefix("https://"),
                context=ssl.create_default_context(
                    cafile=str(self.private.parent / "tls/certificate.pem")
                ),
                timeout=5,
            )
            try:
                headers = {"Authorization": "APIToken " + self.state.tokens[endpoint]}
                connection.request("GET", path, headers=headers)
                response = connection.getresponse()
                response.read()
                if recover and response.status == HTTPStatus.OK:
                    connection.request("DELETE", path, headers=headers)
                    response = connection.getresponse()
                    response.read()
                    require(
                        response.status == HTTPStatus.OK,
                        "independent fixture deletion failed",
                    )
                    connection.request("GET", path, headers=headers)
                    response = connection.getresponse()
                    response.read()
                require(
                    response.status == HTTPStatus.NOT_FOUND
                    and (endpoint, path) not in self.resources,
                    "independent object absence check failed",
                )
            finally:
                connection.close()
