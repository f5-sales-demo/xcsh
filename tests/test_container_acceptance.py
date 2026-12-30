import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "acceptance",
    Path(__file__).resolve().parents[1] / "scripts/container/acceptance.py",
)
assert spec is not None
assert spec.loader is not None
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)


OPENAI = "litellm/openai"
ANTHROPIC = "litellm/anthropic"


def session(provider="litellm"):
    return {"type": "session", "provider": provider, "model": "fixture-startup"}


class AcceptanceTests(unittest.TestCase):
    def test_live_prompts_explain_authorized_scope_and_preserve_evidence(self):
        assert (
            "Never enumerate environment variables"
            in acceptance.ACCEPTANCE_SYSTEM_PROMPT
        )
        assert "Do not merge stderr" in acceptance.ACCEPTANCE_SYSTEM_PROMPT
        for service in acceptance.LIVE:
            prompt = acceptance.live_prompt(service)
            assert "explicitly authorized" in prompt
            assert "supplied" in prompt
            assert "last line" in prompt
            assert "summarize" in prompt
            assert "Reply exactly" not in prompt
            assert "no explanation" not in prompt

    def test_deferred_service_is_reported_and_never_claims_full_suite_coverage(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            workspace = root / "workspace"
            workspace.mkdir()
            report = root / "report.json"
            subprocess_calls = []

            def run(command, **kwargs):
                subprocess_calls.append(command)
                if "inspect" in command:
                    return SimpleNamespace(
                        stdout=json.dumps(
                            [
                                {
                                    "Id": "sha256:fixture",
                                    "Architecture": "arm64",
                                }
                            ]
                        )
                    )
                if command[-1] == "container-test":
                    return SimpleNamespace(
                        returncode=0, stdout="xcsh/23.5.2\n", stderr=""
                    )
                if command[-1] == acceptance.LOCAL_PROMPT:
                    (workspace / "status.txt").write_text("complete\n")
                    (workspace / "acceptance-result.json").write_text(
                        json.dumps(
                            {
                                "rg": 2,
                                "jq": 42,
                                "python": 42,
                                "browser": "XCSH_BROWSER_42",
                                "edited": True,
                            }
                        )
                    )
                return SimpleNamespace(returncode=0, stdout="", stderr="")

            with (
                patch.object(acceptance.platform, "machine", return_value="arm64"),
                patch.object(acceptance.subprocess, "run", side_effect=run),
                patch.object(
                    acceptance,
                    "evaluate",
                    side_effect=lambda *_args, **_kwargs: {"passed": True},
                ),
            ):
                assert acceptance.acceptance(
                    ["podman", "run", "candidate"],
                    str(workspace),
                    [
                        "--candidate",
                        "--live",
                        "--defer-service",
                        "firecrawl",
                        "--expected-version",
                        "23.5.2",
                        "--report",
                        str(report),
                    ],
                )
            outcomes = json.loads(report.read_text())
            assert outcomes["schemaVersion"] == 2
            assert outcomes["passed"]
            assert not list(workspace.iterdir())
            assert {sample["family"] for sample in outcomes["samples"]} == {
                OPENAI,
                ANTHROPIC,
            }
            for family in (OPENAI, ANTHROPIC):
                commands = [
                    command
                    for command in subprocess_calls
                    if "--model-family" in command and command[-2] == family
                ]
                assert len(commands) == 3 * len(acceptance.LIVE)
            assert not outcomes["fullSuitePassed"]
            assert outcomes["deferredServices"] == ["firecrawl"]
            services = {sample["service"] for sample in outcomes["samples"]}
            assert services == {"local", *acceptance.LIVE} - {"firecrawl"}
            assert all(
                command[-1] != acceptance.LIVE["firecrawl"][0]
                for command in subprocess_calls
            )

    def test_explicit_families_replace_defaults_and_legacy_flag_is_rejected(self):
        arguments = ["--expected-version", "23.5.2", "--report", "report.json"]
        assert acceptance.parse_options(arguments).model_family == (OPENAI, ANTHROPIC)
        assert acceptance.parse_options(
            [*arguments, "--model-family", ANTHROPIC, "--model-family", ANTHROPIC]
        ).model_family == [ANTHROPIC, ANTHROPIC]
        with patch("sys.stderr"), self.assertRaises(SystemExit):  # noqa: PT027
            acceptance.parse_options([*arguments, "--model", OPENAI])

    def test_sample_records_route_without_raw_events_or_credentials(self):
        events = [
            session(),
            {"type": "tool_execution_start", "toolCallId": "id", "toolName": "bash"},
            {
                "type": "tool_execution_end",
                "toolCallId": "id",
                "toolName": "bash",
                "isError": False,
                "result": "credential-never-recorded",
            },
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "litellm",
                    "model": "fixture-reply",
                    "api": "openai-responses",
                    "stopReason": "stop",
                    "content": [{"type": "text", "text": "MARKER"}],
                },
            },
        ]
        output = "\n".join(json.dumps(event) for event in events)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for status, stdout, category in (
                (0, output, "passed"),
                (1, output, "process_failure"),
                (1, "", "process_failure"),
                (0, "malformed event", "invalid_events"),
            ):
                with (
                    self.subTest(status=status, category=category),
                    patch.object(
                        acceptance.subprocess,
                        "run",
                        return_value=SimpleNamespace(
                            returncode=status,
                            stdout=stdout,
                            stderr="credential-never-recorded",
                        ),
                    ) as run,
                ):
                    sample = acceptance.run_sample(
                        ["podman", "run", "image"],
                        root,
                        SimpleNamespace(timeout=10),
                        (OPENAI, 1, "", "prompt", "MARKER"),
                    )
                    assert run.call_args.args[0][-3:] == [
                        "--model-family",
                        OPENAI,
                        "prompt",
                    ]
                    assert sample["family"] == OPENAI
                    assert sample["category"] == category
                    assert sample["passed"] == (category == "passed")
                    assert "credential-never-recorded" not in json.dumps(sample)
                    if sample["passed"]:
                        assert sample["resolved"] == {
                            "provider": "litellm",
                            "model": "fixture-reply",
                            "api": "openai-responses",
                        }
            with patch.object(
                acceptance.subprocess,
                "run",
                side_effect=subprocess.TimeoutExpired(["podman"], 10, output="private"),
            ):
                sample = acceptance.run_sample(
                    ["podman", "run", "image"],
                    root,
                    SimpleNamespace(timeout=10),
                    (OPENAI, 1, "local", "prompt", "MARKER"),
                )
                assert not sample["passed"]
                assert sample["category"] == "timeout"
            assert not list(root.iterdir())

    def test_local_summary_keeps_complete_tool_execution_required(self):
        events: list[dict[str, Any]] = [session("anthropic")]
        for index, name in enumerate(("bash", "edit", "python", "python", "puppeteer")):
            identifier = str(index)
            events.extend(
                [
                    {
                        "type": "tool_execution_start",
                        "toolCallId": identifier,
                        "toolName": name,
                    },
                    {
                        "type": "tool_execution_end",
                        "toolCallId": identifier,
                        "toolName": name,
                        "isError": False,
                    },
                ]
            )
        events.append(
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "anthropic",
                    "model": "claude-sonnet-5",
                    "api": "anthropic-messages",
                    "stopReason": "stop",
                    "content": [
                        {
                            "type": "text",
                            "text": "Verified search, JSON, edit, persistent Python and browser.\nLOCAL_ACCEPTANCE_OK",
                        }
                    ],
                },
            }
        )
        assert acceptance.evaluate(
            events,
            ANTHROPIC,
            "LOCAL_ACCEPTANCE_OK",
            local=True,
            service="local",
        )["passed"]
        events[4]["isError"] = True
        assert not acceptance.evaluate(
            events,
            ANTHROPIC,
            "LOCAL_ACCEPTANCE_OK",
            local=True,
            service="local",
        )["passed"]

    def test_text_only_success_is_rejected(self):
        events: list[dict[str, Any]] = [
            session(),
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "litellm",
                    "model": "gpt-6.1-sol",
                    "api": "openai-responses",
                    "stopReason": "stop",
                    "content": [{"type": "text", "text": "LOCAL_ACCEPTANCE_OK"}],
                },
            },
        ]
        assert not acceptance.evaluate(events, OPENAI, "LOCAL_ACCEPTANCE_OK")["passed"]

    def test_f5_curl_inventory_requires_operation_and_returned_fields(self):
        calls: dict[str, dict[str, Any]] = {
            "inventory": {
                "toolName": "bash",
                "args": {
                    "command": 'curl -fsS -H "Authorization: APIToken $XCSH_API_TOKEN" "${XCSH_API_URL%/}/api/web/namespaces"'
                },
            }
        }
        results = [
            {
                "toolCallId": "inventory",
                "result": {
                    "content": [{"type": "text", "text": '{"items":[],"errors":[]}'}],
                },
            }
        ]
        assert acceptance.live_evidence(calls, results, "f5")
        calls["inventory"]["args"]["command"] = "printf LIVE_F5_OK"
        assert not acceptance.live_evidence(calls, results, "f5")
        calls["inventory"] = {"toolName": "xcsh_context", "args": {"action": "show"}}
        assert not acceptance.live_evidence(calls, results, "f5")
        calls["inventory"] = {
            "toolName": "xcsh_api",
            "args": {"method": "GET", "path": "/api/web/namespaces"},
        }
        assert acceptance.live_evidence(calls, results, "f5")

    def test_malformed_tool_events_and_unmatched_calls_are_rejected(self):
        events: list[dict[str, Any]] = [{"type": "tool_execution_start"}]
        assert not acceptance.evaluate(events, OPENAI, "MARKER")["passed"]
        assert not acceptance.evaluate([None], OPENAI, "MARKER")["passed"]

    def test_invalid_selector_and_flat_content_are_rejected(self):
        assert not acceptance.evaluate([], "unqualified", "MARKER")["passed"]
        events: list[dict[str, Any]] = [
            session(),
            {
                "type": "message_end",
                "message": {"role": "assistant", "content": "MARKER"},
            },
        ]
        assert not acceptance.evaluate(events, OPENAI, "MARKER")["passed"]

    def test_live_marker_from_a_shell_echo_is_rejected(self):
        events: list[dict[str, Any]] = [
            session(),
            {
                "type": "tool_execution_start",
                "toolCallId": "fixture",
                "toolName": "bash",
                "args": {"command": "printf LIVE_GITHUB_OK"},
            },
            {
                "type": "tool_execution_end",
                "toolCallId": "fixture",
                "toolName": "bash",
                "isError": False,
                "result": {"content": [{"text": "LIVE_GITHUB_OK"}]},
            },
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "litellm",
                    "model": "gpt-6.1-sol",
                    "api": "openai-responses",
                    "stopReason": "stop",
                    "content": [{"type": "text", "text": "LIVE_GITHUB_OK"}],
                },
            },
        ]
        assert not acceptance.evaluate(
            events, OPENAI, "LIVE_GITHUB_OK", service="github"
        )["passed"]

    def test_live_summary_requires_successful_service_results_and_final_marker(self):
        events: list[dict[str, Any]] = [
            session("anthropic"),
            {
                "type": "tool_execution_start",
                "toolCallId": "github",
                "toolName": "bash",
                "args": {"command": "gh api user && gh api repos/f5-sales-demo/xcsh"},
            },
            {
                "type": "tool_execution_end",
                "toolCallId": "github",
                "toolName": "bash",
                "isError": False,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": '{"login":"fixture","full_name":"f5-sales-demo/xcsh","default_branch":"main"}',
                        }
                    ]
                },
            },
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "anthropic",
                    "model": "claude-sonnet-5",
                    "api": "anthropic-messages",
                    "stopReason": "stop",
                    "content": [
                        {
                            "type": "text",
                            "text": "Both authorized retrievals succeeded.\n\nLIVE_GITHUB_OK",
                        }
                    ],
                },
            },
        ]
        assert acceptance.evaluate(
            events, ANTHROPIC, "LIVE_GITHUB_OK", service="github"
        )["passed"]
        events[2]["isError"] = True
        assert not acceptance.evaluate(
            events, ANTHROPIC, "LIVE_GITHUB_OK", service="github"
        )["passed"]

    def test_matching_tool_result_and_resolved_route_are_required(self):
        events: list[dict[str, Any]] = [
            session(),
            {
                "type": "tool_execution_start",
                "toolCallId": "fixture",
                "toolName": "bash",
            },
            {
                "type": "tool_execution_end",
                "toolCallId": "fixture",
                "toolName": "bash",
                "isError": False,
            },
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "provider": "litellm",
                    "model": "gpt-6.1-sol",
                    "api": "openai-responses",
                    "stopReason": "stop",
                    "content": [{"type": "text", "text": "MARKER"}],
                },
            },
        ]
        assert acceptance.evaluate(events, OPENAI, "MARKER")["passed"]
        events[2]["isError"] = True
        assert not acceptance.evaluate(events, OPENAI, "MARKER")["passed"]


if __name__ == "__main__":
    unittest.main()
