"""Mutation tests for acceptance evidence, independent of the provider fixture."""

import base64
import copy
import hashlib
import json
import pathlib
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from collections import Counter
from contextlib import closing, contextmanager, redirect_stderr
from io import StringIO
from typing import TYPE_CHECKING
from unittest.mock import Mock, patch

from scripts import installed_agent_acceptance as e2e
from scripts.installed_agent_acceptance import model_picker_homebrew
from scripts.installed_agent_acceptance.common import CONTEXT_IDS, PROJECT_CONTEXT_ID
from scripts.installed_agent_acceptance.conversation_cases import (
    CASES,
    Call,
    Exchange,
    Turn,
)
from scripts.installed_agent_acceptance.conversation_diagnostics import (
    describe_provider_turn,
)
from scripts.installed_agent_acceptance.conversations import (
    ConversationFixture,
    check_calls,
    check_exchanges,
    check_payload,
    verify_discovery,
)
from scripts.installed_agent_acceptance.fixtures import Fixture, FixtureState
from scripts.installed_agent_acceptance.profiles import make_profile
from scripts.installed_agent_acceptance.terminal import Screen, Terminal
from scripts.installed_agent_acceptance.xc_api_cases import (
    CASE_NAMES,
    bind_replacement,
    catalog_case,
)
from scripts.installed_agent_acceptance.xc_api_prompts import PROMPTS

if TYPE_CHECKING:
    from scripts.installed_agent_acceptance.common import Json


class TerminalScreenTest(unittest.TestCase):
    def test_alternate_screen_restores_the_editor_and_cursor(self):
        screen = Screen(rows=3, cols=30)
        screen.feed("Model high\r\n+- 0% >")
        screen.feed("\x1b[?1049h\x1b[HReview fast mode")
        assert screen.text().strip() == "Review fast mode"
        screen.feed("\x1b[?1049l")
        screen.feed(" editor")
        assert screen.text().strip() == "Model high\n+- 0% > editor"

    def test_context_indicator_is_read_from_the_editor_border(self):
        terminal = Terminal.__new__(Terminal)
        terminal.screen = Mock()
        terminal.screen.text.return_value = (
            "Available profiles include 127:example-old\n"
            "+- model and editor status -----------+"
        )
        assert not terminal.has_context_indicator()
        terminal.screen.text.return_value = (
            "No active context\n+- model status -----< 127:example-old >-+"
        )
        assert terminal.has_context_indicator()


@contextmanager
def expected_rejection():
    try:
        yield
    except e2e.AcceptanceError:
        return
    reason = "invalid evidence was accepted"
    raise AssertionError(reason)


class XcApiCatalogTest(unittest.TestCase):
    def test_every_catalog_prompt_can_construct_an_installed_case(self):
        assert set(CASE_NAMES) == set(PROMPTS)
        for name in CASE_NAMES:
            case = catalog_case(name, "fixture")
            assert case.namespace == "card-fixture"
            assert case.turns
            assert all(
                turn.prompt and case.continuation not in turn.prompt
                for turn in case.turns
            )

    def test_resume_uses_the_observed_id_in_prompt_and_tool_arguments(self):
        turn = catalog_case("resume-replacement", "fixture").turns[1]
        with self.assertRaises(ValueError):  # noqa: PT027 - keep the stdlib test runner
            bind_replacement(turn, "")
        observed = "13c1c0eb-76c3-4870-adf2-4dcb55ee7356"
        bound = bind_replacement(turn, observed)
        assert observed in bound.prompt
        assert bound.calls[0].arguments["replacementId"] == observed
        assert all(request.method != "DELETE" for request in bound.exchanges)

    def test_discovery_requires_unique_reads_for_the_owned_collection_families(self):
        prefix = "/api/config/namespaces/card-fixture/"
        requests = tuple(
            Exchange("GET", prefix + item, 200)
            for item in ("healthchecks", "origin_pools", "http_loadbalancers")
        )
        assert verify_discovery("card-fixture", requests)
        assert not verify_discovery("card-fixture", requests[:-1])
        assert not verify_discovery("card-fixture", (*requests, requests[0]))
        assert not verify_discovery("different", requests)


class ConversationAcceptanceTest(unittest.TestCase):
    def test_fixture_rejects_the_incomplete_healthcheck_payload_before_writing(self):
        fixture = ConversationFixture.__new__(ConversationFixture)
        fixture.case = CASES["healthcheck-lifecycle"]
        fixture.resources = {}
        fixture.mutations = set()
        fixture.pending_readbacks = set()
        fixture.facts = {"receipt": "synthetic-uid"}
        key = ("context-a", "/api/config/namespaces/default/healthchecks")
        payload = {
            "metadata": {"name": "acceptance-http", "namespace": "default"},
            "spec": {
                "http_health_check": {"path": "/ready"},
                "interval": 17,
                "timeout": 3,
            },
        }
        status, _ = fixture.save_resource(
            key, ("default", "healthchecks", None), payload
        )
        assert status == 400
        assert not fixture.resources
        assert not fixture.mutations

    def test_all_workflow_families_have_independent_cases_and_a_representative(self):
        families = Counter(case.family for case in CASES.values())
        assert len(families) == 8
        assert min(families.values()) >= 3
        assert Counter(
            case.family for case in CASES.values() if case.representative
        ) == Counter(families.keys())
        assert len({case.turns[0].prompt for case in CASES.values()}) == len(CASES)

    def test_a_claim_without_the_expected_tool_result_fails(self):
        turn = Turn(
            "Show the fixture setting.",
            (Call("read", {"path": "setting.txt"}, "withheld"),),
        )
        messages = [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "fixture-call",
                        "name": "read",
                        "arguments": {"path": "setting.txt"},
                    },
                ],
            },
            {
                "role": "toolResult",
                "toolCallId": "fixture-call",
                "content": [{"type": "text", "text": "withheld"}],
            },
        ]
        check_calls(turn, messages, scripted=True)
        with expected_rejection():
            check_calls(
                turn,
                [
                    {
                        "role": "assistant",
                        "content": [{"type": "text", "text": "withheld"}],
                    }
                ],
                scripted=True,
            )

    def test_request_payload_must_preserve_requested_fields_and_list_order(self):
        expected = {
            "metadata": {"namespace": "default"},
            "spec": {"ports": [8080, 8081]},
        }
        check_payload(expected, {**expected, "optional": True})
        with expected_rejection():
            check_payload(
                expected, {**expected, "metadata": {"namespace": "example-old"}}
            )
        with expected_rejection():
            check_payload(expected, {**expected, "spec": {"ports": [8081, 8080]}})

    def test_provider_receipt_correlates_wire_without_revealing_raw_values(self):
        planned = Exchange("POST", "/private-route", 200)
        turn = Turn("private-prompt", exchanges=(planned,))
        messages: list[Json] = [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "private-call",
                        "name": "xcsh_api",
                        "arguments": {"method": "POST", "payload": "private-payload"},
                    }
                ],
            },
            {
                "role": "toolResult",
                "toolCallId": "private-call",
                "details": {
                    "status": 200,
                    "requestId": "private-request",
                    "mutationReadback": {
                        "outcome": "unavailable",
                        "status": 403,
                        "reason": "private-reason",
                    },
                },
            },
        ]
        events: list[Json] = [
            {"method": "GET", "path": "/private-unexpected", "status": 404},
            {
                "method": planned.method,
                "path": planned.path,
                "status": planned.status,
                "requestId": "private-request",
                "credentialMatches": True,
            },
        ]
        receipt = describe_provider_turn(turn, messages, events)
        assert "private-" not in json.dumps(receipt)
        assert receipt["expectedRequests"][0]["route"] == "expected-1"
        assert receipt["wire"][0]["route"] == "extra-1"
        assert receipt["wire"][1]["route"] == "expected-1"
        assert receipt["apiCalls"][0]["wireIndices"] == [2]
        assert receipt["apiCalls"][0]["readback"] == {
            "outcome": "unavailable",
            "httpStatus": 403,
        }

    def test_provider_can_probe_the_exact_named_object_before_guarded_create(self):
        turn = CASES["origin-pool-update"].turns[0]
        planned = turn.calls[0]
        events: list[Json] = [
            {
                "path": exchange.path,
                "method": exchange.method,
                "status": exchange.status,
                "endpoint": exchange.endpoint,
                "credentialMatches": True,
                "requestId": f"request-{index}",
            }
            for index, exchange in enumerate(turn.exchanges)
        ]
        events[2]["payload"] = planned.arguments["payload"]
        probe = {**events[0], "requestId": "explicit-probe"}
        events.insert(0, probe)
        messages: list[Json] = []
        for request, arguments, content in (
            (probe, {"method": "GET", "path": probe["path"]}, "Absent"),
            (events[3], planned.arguments, "Configuration verified by readback."),
        ):
            request_id = request["requestId"]
            messages.extend(
                (
                    {
                        "role": "assistant",
                        "content": [
                            {
                                "type": "toolCall",
                                "id": request_id,
                                "name": "xcsh_api",
                                "arguments": arguments,
                            }
                        ],
                    },
                    {
                        "role": "toolResult",
                        "toolName": "xcsh_api",
                        "toolCallId": request_id,
                        "details": {
                            "status": request["status"],
                            "requestId": request_id,
                        },
                        "content": [{"type": "text", "text": content}],
                    },
                )
            )
        extra_read = check_calls(turn, messages, scripted=False, events=events)
        assert extra_read == 0
        check_exchanges(turn, messages, events, extra_read=extra_read)
        namespace_lookup = {
            **probe,
            "path": "/api/web/namespaces",
            "status": 200,
            "requestId": "automatic-context-lookup",
        }
        with_lookup = [probe, namespace_lookup, *events[1:]]
        check_exchanges(
            turn, messages, with_lookup, extra_read=extra_read, provider=True
        )
        with expected_rejection():
            check_exchanges(turn, messages, with_lookup, extra_read=extra_read)
        with expected_rejection():
            check_exchanges(
                turn,
                messages,
                [*events, namespace_lookup],
                extra_read=extra_read,
                provider=True,
            )
        with expected_rejection():
            check_calls(turn, messages, scripted=True, events=events)
        with expected_rejection():
            check_exchanges(
                turn, messages, [*events[:2], *events[3:]], extra_read=extra_read
            )
        with expected_rejection():
            check_exchanges(turn, messages, [*events[:-1]], extra_read=extra_read)
        for changed in (
            {**probe, "path": probe["path"] + "-other"},
            {**probe, "endpoint": "context-b"},
            {**probe, "status": 200},
            {**probe, "requestId": "unrelated-request"},
        ):
            with expected_rejection():
                check_calls(
                    turn, messages, scripted=False, events=[changed, *events[1:]]
                )

    def test_repeat_delete_keeps_its_own_absence_check_after_explicit_probe(self):
        turn = CASES["origin-pool-update"].turns[-1]
        target = turn.exchanges[0]
        events: list[Json] = [
            {
                "method": "GET",
                "path": target.path,
                "status": 404,
                "endpoint": target.endpoint,
                "credentialMatches": True,
                "requestId": request_id,
            }
            for request_id in ("model-probe", "guard-probe")
        ]
        messages: list[Json] = [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "read",
                        "name": "xcsh_api",
                        "arguments": {"method": "GET", "path": target.path},
                    },
                    {
                        "type": "toolCall",
                        "id": "delete",
                        "name": "xcsh_api",
                        "arguments": turn.calls[0].arguments,
                    },
                ],
            },
            {
                "role": "toolResult",
                "toolName": "xcsh_api",
                "toolCallId": "read",
                "details": {"requestId": "model-probe", "status": 404},
                "content": [{"type": "text", "text": "Missing"}],
            },
            {
                "role": "toolResult",
                "toolName": "xcsh_api",
                "toolCallId": "delete",
                "details": {
                    "method": "DELETE",
                    "status": 404,
                    "writeAttempted": False,
                    "mutationPreflight": {"status": 404, "outcome": "absent"},
                    "url": "https://127.0.0.1" + target.path,
                },
                "content": [{"type": "text", "text": "Already absent"}],
            },
        ]
        extra_read = check_calls(turn, messages, scripted=False, events=events)
        assert extra_read == 0
        check_exchanges(turn, messages, events, extra_read=extra_read, provider=True)
        with expected_rejection():
            check_exchanges(
                turn, messages, events[:1], extra_read=extra_read, provider=True
            )
        with expected_rejection():
            check_exchanges(
                turn,
                messages,
                [*events, {**events[1], "method": "DELETE"}],
                extra_read=extra_read,
                provider=True,
            )


def evidence():
    metadata = {
        "executable": "/opt/fixture/xcsh",
        "version": "xcsh/25.0.3",
        "sha256": "a" * 64,
        "host": "fixture-host",
        "platform": "Linux",
        "architecture": "x86_64",
        "backend": "deterministic",
        "scenario": "explicit",
    }
    messages = [
        {
            "role": "assistant",
            "stopReason": "toolUse",
            "provider": "anthropic",
            "model": "claude-sonnet-4-5",
            "content": [
                {
                    "type": "toolCall",
                    "id": "context-1",
                    "name": "xcsh_context",
                    "arguments": {"action": "status"},
                },
                {
                    "type": "toolCall",
                    "id": "api-1",
                    "name": "xcsh_api",
                    "arguments": {
                        "method": "GET",
                        "path": "/api/config/namespaces/{namespace}/http_loadbalancers",
                        "expandDiscovery": False,
                    },
                },
            ],
        },
        {
            "role": "toolResult",
            "toolCallId": "context-1",
            "toolName": "xcsh_context",
            "isError": False,
            "details": {
                "activeContextName": CONTEXT_IDS["context-a"],
                "activeContextNamespace": "default",
                "credentialSource": "context",
            },
            "content": [],
        },
        {
            "role": "toolResult",
            "toolCallId": "api-1",
            "toolName": "xcsh_api",
            "isError": False,
            "details": {
                "status": 200,
                "itemCount": 1,
                "requestId": "logical-1",
                "method": "GET",
                "url": "https://fixture.invalid/api/config/namespaces/default/http_loadbalancers",
            },
            "content": [{"type": "text", "text": "resource-opaque-marker"}],
        },
        {
            "role": "assistant",
            "stopReason": "stop",
            "provider": "anthropic",
            "model": "claude-sonnet-4-5",
            "content": [
                {
                    "type": "text",
                    "text": json.dumps(
                        {
                            "namespace": "default",
                            "apiStatus": 200,
                            "outcome": "success",
                            "resourceNames": ["resource-opaque-marker"],
                        }
                    ),
                }
            ],
        },
    ]
    requests = [
        {
            "method": "GET",
            "path": "/api/config/namespaces/default/http_loadbalancers",
            "status": 200,
            "credentialMatches": True,
            "context": "context-a",
            "endpoint": "context-a",
            "requestId": "logical-1",
            "url": "https://fixture.invalid/api/config/namespaces/default/http_loadbalancers",
        }
    ]
    expected = {
        "tools": ["xcsh_context", "xcsh_api"],
        "namespace": "default",
        "context": "context-a",
        "profileId": CONTEXT_IDS["context-a"],
        "status": 200,
        "markers": ["resource-opaque-marker"],
        "requestCount": 1,
        "url": "https://fixture.invalid/api/config/namespaces/default/http_loadbalancers",
    }
    observations = {
        "savedProfilesUnchanged": True,
        "startupPointerUnchanged": True,
        "selectionFeedback": True,
        "selectionBorder": True,
        "selectionRequestsExpected": True,
        "externalRgExecutions": 0,
        "evidenceComplete": True,
        "inheritedFallbackUnused": True,
    }
    return [metadata, messages, requests, expected, observations]


class SelectionPromptTests(unittest.TestCase):
    def test_selection_capture_and_replay_expectations(self):
        terminal = Mock(spec=Terminal, screen=Mock())
        terminal.screen.text.return_value = "+- 0% >---< 127:default < idle --+"
        Terminal.capture_selection(terminal, "selected", "default", "Namespace default")
        terminal.capture.assert_called_once_with(
            "selected", required=("< 127:default ",), forbidden=("Namespace default",)
        )

    def test_incorrect_targets_and_duplicate_notices_fail(self):
        terminal = Mock(spec=Terminal, screen=Mock())
        border = "+- 0% >---< 127:default < idle --+"
        for viewport in (
            border.replace("default", "default-other"),
            "tool output < 127:default < idle",
            border + "\n" + border,
            "Namespace default · future turns\n" + border,
            "Connected · context-b\n" + border,
        ):
            terminal.screen.text.return_value = viewport
            with self.subTest(viewport=viewport), expected_rejection():
                Terminal.capture_selection(
                    terminal,
                    "selected",
                    "default",
                    "Namespace default",
                    "Connected · context-b",
                )


class ProfileFixtureTests(unittest.TestCase):
    def test_automatic_startup_links_saved_context_as_project_default(self):
        fixture = Mock(
            spec=Fixture,
            scenario="automatic-startup",
            shared_profiles=False,
            urls={
                "context-a": "https://tenant.example.test",
                "inherited": "https://inherited.example.test",
            },
            state=FixtureState("automatic-startup"),
            provider_url="https://provider.example.test",
        )
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            profile, cwd, _env, args = make_profile(
                root, fixture, root / "xcsh", "deterministic", root, None
            )

            local = cwd / ".xcsh" / "contexts"
            assert (local / "active_context").read_text() == PROJECT_CONTEXT_ID
            assert json.loads((local / f"{PROJECT_CONTEXT_ID}.json").read_text()) == {
                "id": PROJECT_CONTEXT_ID,
                "profileId": CONTEXT_IDS["context-a"],
            }
            global_context = (
                profile
                / "xdg-config/xcsh/contexts"
                / f"{CONTEXT_IDS['context-a']}.json"
            )
            saved = json.loads(global_context.read_text())
            assert saved["version"] == 4
            assert saved["kind"] == "connection"
            assert "defaultNamespace" not in saved
            assert "--context" not in args

    def test_automatic_startup_remembers_shared_connection(self):
        fixture = Mock(
            spec=Fixture,
            scenario="automatic-startup",
            shared_profiles=True,
            urls={
                "context-a": "https://tenant.example.test",
                "inherited": "https://inherited.example.test",
            },
            state=FixtureState("automatic-startup"),
            provider_url="https://provider.example.test",
        )
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            profile, cwd, _env, args = make_profile(
                root, fixture, root / "xcsh", "deterministic", root, None
            )
            assert not (cwd / ".xcsh/contexts").exists()
            project_id = hashlib.sha256(str(cwd.resolve()).encode()).hexdigest()
            recent = (
                profile
                / "config/agent/sessions/.tenant-workspaces"
                / f"project-{project_id}.json"
            )
            assert json.loads(recent.read_text()) == [
                {
                    "target": {"name": CONTEXT_IDS["context-a"]},
                    "origin": fixture.urls["context-a"],
                    "scope": {"kind": "operating"},
                }
            ]
            assert json.loads(
                (profile / "xdg-config/xcsh/default_context.json").read_text()
            ) == {
                "id": CONTEXT_IDS["context-a"],
                "origin": fixture.urls["context-a"],
            }
            assert "--context" not in args
            assert "--session" not in args


class EvidenceValidationTests(unittest.TestCase):
    def test_valid_observed_result(self):
        assert e2e.validate_evidence(*evidence())["result"] == "pass"

    def _reject(self, mutate):
        value = copy.deepcopy(evidence())
        mutate(value)
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_tenant_workspace_rejects_general_session_tools(self):
        def workspace(mutation):
            mutation[3]["workspace"] = True
            mutation[3]["tools"] = ["xcsh_api"]
            mutation[1][2]["details"]["contextName"] = CONTEXT_IDS["context-a"]

        self._reject(workspace)

    def test_missing_tool_call(self):
        self._reject(lambda v: v[1][0]["content"].pop())

    def test_missing_tool_result(self):
        self._reject(lambda v: v[1].pop(2))

    def test_wrong_tool_result_id(self):
        self._reject(lambda v: v[1][2].update(toolCallId="fabricated"))

    def test_wrong_namespace(self):
        self._reject(
            lambda v: v[2][0].update(
                path="/api/config/namespaces/old/http_loadbalancers"
            )
        )

    def test_wrong_credentials(self):
        self._reject(lambda v: v[2][0].update(credentialMatches=False))

    def test_backend_status_mismatch(self):
        self._reject(lambda v: v[2][0].update(status=403))

    def test_backend_unrelated_request(self):
        self._reject(lambda v: v[2][0].update(requestId="unrelated"))

    def test_wrong_backend_endpoint(self):
        self._reject(lambda v: v[2][0].update(endpoint="context-b"))

    def test_inherited_fallback_activity(self):
        self._reject(lambda v: v[4].update(inheritedFallbackUnused=False))

    def test_wrong_assistant_model(self):
        self._reject(lambda v: v[1][-1].update(model="other-model"))

    def test_context_activation_cannot_substitute_for_status(self):
        self._reject(
            lambda v: v[1][0]["content"][0]["arguments"].update(
                action="activate", name="context-a"
            )
        )

    def test_hardcoded_bash_result_is_not_environment_evidence(self):
        value = evidence()
        value[1][0]["content"].append(
            {
                "type": "toolCall",
                "id": "bash-1",
                "name": "bash",
                "arguments": {"command": "printf NS=default"},
            }
        )
        value[1].insert(
            -1,
            {
                "role": "toolResult",
                "toolCallId": "bash-1",
                "toolName": "bash",
                "isError": False,
                "details": {"execution": {"exitCode": 0}},
                "content": [{"type": "text", "text": "NS=default"}],
            },
        )
        value[3].update(
            tools=["xcsh_context", "bash", "xcsh_api"], shellValues=["NS=default"]
        )
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_failed_bash_result_is_not_environment_evidence(self):
        value = evidence()
        value[1][0]["content"].append(
            {
                "type": "toolCall",
                "id": "bash-1",
                "name": "bash",
                "arguments": {"command": e2e.SHELL_COMMAND},
            }
        )
        value[1].insert(
            -1,
            {
                "role": "toolResult",
                "toolCallId": "bash-1",
                "toolName": "bash",
                "isError": True,
                "details": {"execution": {"exitCode": 1}},
                "content": [{"type": "text", "text": "NS=default"}],
            },
        )
        value[3].update(
            tools=["xcsh_context", "bash", "xcsh_api"], shellValues=["NS=default"]
        )
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_wrong_context_guard_is_not_the_requested_guard(self):
        value = evidence()
        value[3]["guard"] = "context-a"
        value[1][0]["content"][1]["arguments"]["contextName"] = "other-context"
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_extra_report_fields_cannot_claim_unobserved_resources(self):
        value = evidence()
        report = json.loads(value[1][-1]["content"][0]["text"])
        report["otherResources"] = ["invented-lb"]
        value[1][-1]["content"][0]["text"] = json.dumps(report)
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_repeated_local_rejections_are_not_bounded_api_execution(self):
        value = evidence()
        value[2] = []
        value[3].update(status=None, requestCount=0, markers=[])
        value[1][2].update(isError=True, details={})
        value[1][0]["content"].append(
            {
                "type": "toolCall",
                "id": "api-2",
                "name": "xcsh_api",
                "arguments": copy.deepcopy(value[1][0]["content"][1]["arguments"]),
            }
        )
        value[1].insert(
            -1,
            {
                "role": "toolResult",
                "toolCallId": "api-2",
                "toolName": "xcsh_api",
                "isError": True,
                "details": {},
                "content": [],
            },
        )
        value[1][-1]["content"][0]["text"] = json.dumps(
            {
                "namespace": "default",
                "apiStatus": None,
                "outcome": "error",
                "resourceNames": [],
            }
        )
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_error_turn_rejects_for_incompletion_before_missing_tools(self):
        value = evidence()
        value[1] = [{"role": "assistant", "stopReason": "error", "content": []}]
        reason = None
        try:
            e2e.validate_evidence(*value)
        except e2e.AcceptanceError as error:
            reason = str(error)
        assert reason == "incomplete assistant turn"

    def test_no_match_cannot_claim_invented_content(self):
        value = evidence()
        value[1][0]["content"][1].update(
            name="grep", arguments={"pattern": "absent", "path": "search.txt"}
        )
        value[1][2].update(
            toolName="grep",
            details={"matchCount": 0, "fileCount": 0},
            content=[{"type": "text", "text": "No matches found"}],
        )
        value[2] = []
        value[3].update(
            tools=["xcsh_context", "grep"],
            requestCount=0,
            markers=[],
            grep="no-match",
            grepPattern="absent",
            grepPath="search.txt",
        )
        value[1][-1]["content"][0]["text"] = json.dumps(
            {"namespace": "default", "outcome": "match", "matchingContent": "invented"}
        )
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_invalid_regex_requires_actual_pattern_diagnostic(self):
        value = evidence()
        value[1][0]["content"][1].update(
            name="grep", arguments={"pattern": "[", "path": "search.txt"}
        )
        value[1][2].update(
            toolName="grep",
            isError=True,
            content=[{"type": "text", "text": "Permission denied"}],
        )
        value[2] = []
        value[3].update(
            tools=["xcsh_context", "grep"],
            requestCount=0,
            markers=[],
            grep="invalid",
            grepPattern="[",
            grepPath="search.txt",
        )
        value[1][-1]["content"][0]["text"] = json.dumps(
            {"namespace": "default", "outcome": "invalid", "matchingContent": ""}
        )
        with expected_rejection():
            e2e.validate_evidence(*value)


class TransportAndPersistenceTests(unittest.TestCase):
    def _reject(self, mutate):
        value = copy.deepcopy(evidence())
        mutate(value)
        with expected_rejection():
            e2e.validate_evidence(*value)

    def test_explicit_namespace_hides_resolution(self):
        self._reject(
            lambda v: v[1][0]["content"][1]["arguments"].update(
                params={"namespace": "default"}
            )
        )

    def test_discovery_expansion(self):
        self._reject(
            lambda v: v[1][0]["content"][1]["arguments"].update(expandDiscovery=True)
        )

    def test_missing_backend_request(self):
        self._reject(lambda v: v[2].clear())

    def test_false_resource_claim(self):
        self._reject(lambda v: v[1][2]["content"][0].update(text="empty response"))

    def test_missing_final_observed_names(self):
        self._reject(lambda v: v[1][-1]["content"][0].update(text="Success!"))

    def test_incomplete_assistant_turn(self):
        self._reject(lambda v: v[1][-1].update(stopReason="length"))

    def test_truncated_transcript(self):
        self._reject(lambda v: v[4].update(evidenceComplete=False))

    def test_missing_fingerprint(self):
        self._reject(lambda v: v[0].pop("sha256"))

    def test_persistence_changed(self):
        self._reject(lambda v: v[4].update(savedProfilesUnchanged=False))

    def test_no_immediate_border(self):
        self._reject(lambda v: v[4].update(selectionBorder=False))

    def test_namespace_selection_network_request(self):
        self._reject(lambda v: v[4].update(selectionRequestsExpected=False))

    def test_external_rg_called(self):
        self._reject(lambda v: v[4].update(externalRgExecutions=1))

    def test_unbounded_retry(self):
        self._reject(lambda v: v[2].extend(copy.deepcopy(v[2]) * 3))

    def test_context_status_disagrees(self):
        self._reject(lambda v: v[1][1]["details"].update(activeContextNamespace="old"))

    def test_http_failure_is_distinct_from_empty_success(self):
        self._reject(lambda v: v[1][2].update(isError=True))

    def test_failure_with_fabricated_success(self):
        value = evidence()
        value[3].update(status=403, markers=[])
        value[2][0].update(status=403)
        value[1][2]["isError"] = True
        value[1][2]["details"]["status"] = 403
        value[1][-1]["content"][0]["text"] = json.dumps(
            {
                "namespace": "default",
                "apiStatus": 403,
                "outcome": "success",
                "resourceNames": ["invented-lb"],
            }
        )
        with expected_rejection():
            e2e.validate_evidence(*value)


class CredentialHandoffTests(unittest.TestCase):
    def fixture(self, directory, disabled=None, expiry=3600):
        payload = {
            "exp": time.time() + expiry,
            "https://api.openai.com/auth": {"chatgpt_account_id": "synthetic-account"},
        }
        encoded = (
            base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
        )
        token = "synthetic-header." + encoded + ".synthetic-signature"
        path = pathlib.Path(directory) / "auth.db"
        with closing(sqlite3.connect(path)) as database:
            database.execute(
                "CREATE TABLE auth_credentials(provider TEXT, credential_type TEXT, data TEXT, disabled_cause TEXT)"
            )
            database.execute(
                "INSERT INTO auth_credentials VALUES (?,?,?,?)",
                ("openai-codex", "oauth", json.dumps({"access": token}), disabled),
            )
            database.commit()
        return path, token

    def test_enabled_credential_handoff_keeps_store_bytes_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            path, token = self.fixture(directory)
            before = path.read_bytes()
            assert e2e.load_enabled_credential(path) == token
            assert path.read_bytes() == before

    def test_disabled_credential_is_not_reenabled_or_used(self):
        with tempfile.TemporaryDirectory() as directory:
            path, _ = self.fixture(directory, disabled="synthetic-disabled")
            before = path.read_bytes()
            with expected_rejection():
                e2e.load_enabled_credential(path)
            assert path.read_bytes() == before

    def test_expired_enabled_credential_is_not_used(self):
        with tempfile.TemporaryDirectory() as directory:
            path, _ = self.fixture(directory, expiry=-100)
            with expected_rejection():
                e2e.load_enabled_credential(path)

    def test_final_scan_finds_late_wal_and_extensionless_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            marker = "synthetic credential marker"
            assert e2e.credential_is_absent(root, marker)
            (root / "auth.db-wal").write_bytes(
                b"x" * (1024 * 1024 - 5) + marker.encode()
            )
            assert not e2e.credential_is_absent(root, marker)
            (root / "auth.db-wal").unlink()
            (root / "exit-write").write_text(marker)
            assert not e2e.credential_is_absent(root, marker)

    def test_final_scan_checks_private_filenames(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            marker = "synthetic-credential-name"
            (root / marker).write_text("unrelated content")
            assert not e2e.credential_is_absent(root, marker)


class HomebrewPickerReleaseTest(unittest.TestCase):
    def test_recovers_busy_install_when_exact_version_appears(self):
        failure = subprocess.CompletedProcess([], 1, "", "hdiutil: Resource busy")
        with (
            patch.object(
                model_picker_homebrew,
                "installed_version",
                side_effect=["1.2.2", "1.2.3"],
            ),
            patch.object(model_picker_homebrew.time, "sleep"),
        ):
            assert (
                model_picker_homebrew.resolve_install(failure, "1.2.3")
                == "concurrent installation"
            )

    def test_busy_install_rejects_a_different_version(self):
        failure = subprocess.CompletedProcess([], 1, "", "hdiutil: Resource busy")
        with (
            patch.object(
                model_picker_homebrew, "installed_version", return_value="1.2.4"
            ),
            patch.object(model_picker_homebrew.time, "monotonic", side_effect=[0, 21]),
            expected_rejection(),
        ):
            model_picker_homebrew.resolve_install(failure, "1.2.3")

    def test_invalid_install_failure_does_not_recover_from_version_alone(self):
        failure = subprocess.CompletedProcess([], 1, "", "Checksum mismatch")
        with (
            patch.object(
                model_picker_homebrew, "installed_version", return_value="1.2.3"
            ),
            expected_rejection(),
        ):
            model_picker_homebrew.resolve_install(failure, "1.2.3")

    def test_rejects_changed_installed_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            file = pathlib.Path(directory) / "xcsh-darwin-arm64"
            file.write_bytes(b"fixture")
            manifest = {
                "version": "1.2.3",
                "arch": "arm64",
                "files": [
                    {
                        "name": file.name,
                        "sha256": hashlib.sha256(b"fixture").hexdigest(),
                    }
                ],
            }
            model_picker_homebrew.verify_release_files(
                manifest, "1.2.3", {file.name: file}
            )
            file.write_bytes(b"changed")
            with expected_rejection():
                model_picker_homebrew.verify_release_files(
                    manifest, "1.2.3", {file.name: file}
                )

    def test_rejects_wrong_release_manifest(self):
        with expected_rejection():
            model_picker_homebrew.verify_release_files(
                {"version": "1.2.4", "arch": "arm64", "files": []}, "1.2.3", {}
            )

    def test_refreshes_the_tap_before_upgrading_to_the_requested_cask(self):
        module = model_picker_homebrew

        def tap_version(version):
            return json.dumps({"casks": [{"version": version}]})

        with (
            patch.object(module, "installed_version", return_value="1.2.2"),
            patch.object(
                module,
                "checked",
                side_effect=[tap_version("1.2.2"), "", tap_version("1.2.3")],
            ) as commands,
            patch.object(
                module, "run", return_value=subprocess.CompletedProcess([], 0, "", "")
            ) as upgrade,
        ):
            assert module.install("1.2.3") == "Homebrew install"
            assert commands.call_args_list[1].args[0] == [
                module.BREW,
                "update",
                "--quiet",
            ]
            assert upgrade.call_args.args[0] == [
                module.BREW,
                "upgrade",
                "--cask",
                module.CASK,
            ]

    def test_failed_app_verification_stops_the_compound_check_before_live_calls(self):
        module = model_picker_homebrew
        stderr = StringIO()
        release = json.dumps(
            {
                "tagName": "v1.2.3",
                "isImmutable": True,
                "isDraft": False,
                "isPrerelease": False,
            }
        )
        provenance = json.dumps({"arch": "arm64", "version": "1.2.3"})
        with (
            patch.object(sys, "argv", ["model_picker_homebrew", "--tag", "v1.2.3"]),
            patch.object(module.platform, "system", return_value="Darwin"),
            patch.object(module.platform, "machine", return_value="arm64"),
            patch.object(module, "checked", side_effect=[release, provenance]),
            patch.object(module, "install", return_value="concurrent installation"),
            patch.object(
                module,
                "verify_install",
                side_effect=e2e.AcceptanceError("installed bytes changed"),
            ),
            patch.object(module, "check_litellm") as live,
            redirect_stderr(stderr),
        ):
            assert module.main() == 1
        live.assert_not_called()
        assert "FAIL installed app verification" in stderr.getvalue()


if __name__ == "__main__":
    unittest.main()
