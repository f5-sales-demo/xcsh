# ruff: noqa: PLR2004, S101, T201
"""Replay the versioned discovery cases against an installed xcsh in Herdr."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import signal
import subprocess
import tempfile
from hashlib import file_digest
from pathlib import Path
from typing import TYPE_CHECKING

from ai_assistant_herdr import capture, herdr, screen, wait_for
from xcsh_release_herdr import (
    LIVE_ROUTE_KEYS,
    LaunchOptions,
    journal,
    launch,
    message_text,
    send,
)

if TYPE_CHECKING:
    from collections.abc import Iterator

LIBRARY = Path(__file__).resolve().parent.parent / "bench/tool-discovery-v1"
MODEL = "litellm/claude-haiku-5-5"
TRANSPORT = "anthropic-messages"
THINKING = "low"
SEARCH = "search_tool_bm25"


def pending_reply(root: Path, number: int) -> list[dict] | None:
    """Wait for a terminal assistant message for this specific submission."""
    messages = journal(root)
    if sum(m["role"] == "user" for m in messages) != number:
        return None
    if not messages or messages[-1]["role"] != "assistant":
        return None
    return messages if messages[-1].get("stopReason") != "toolUse" else None


def tool_calls(messages: list[dict]) -> list[dict]:
    """Join each call to its result using the tool call ID."""
    results = {m["toolCallId"]: m for m in messages if m["role"] == "toolResult"}
    return [
        {
            "id": block["id"],
            "name": block["name"],
            "arguments": block["arguments"],
            "result": results.get(block["id"]),
        }
        for message in messages
        if message["role"] == "assistant"
        for block in message.get("content", [])
        if block["type"] == "toolCall"
    ]


def text_json(message: dict) -> dict:
    """Decode only the model-facing tool result."""
    with contextlib.suppress(ValueError):
        return json.loads(message_text(message))
    return {}


def expected_calls(turn: dict) -> list[str]:
    """Return the only permitted sequence for this turn."""
    return [SEARCH, *([turn["execution"]["name"]] if "execution" in turn else [])]


def search_arguments(expected: dict, actual: dict) -> bool:
    """Verify requested arguments while allowing the UI narration field."""
    if "query" in expected:
        return {key: value for key, value in actual.items() if key != "_i"} == expected
    return (
        re.search(expected["queryPattern"], actual.get("query", ""), re.IGNORECASE)
        is not None
        and 1 <= actual.get("limit", 8) <= expected["limitMaximum"]
    )


def tool_schema_delivered(turn: dict, requests: list[dict]) -> bool:
    """Check that the next payload contains each registered schema."""
    if len(requests) < 2:
        return False
    before, after = (
        {tool["name"]: tool["schema"] for tool in request["schemas"]}
        for request in requests[:2]
    )
    selected = {match["name"] for match in turn["matches"]}
    if any(
        name in before or not isinstance(after.get(name), dict) for name in selected
    ):
        return False
    execution = turn.get("execution", {})
    argument = execution.get("argument")
    if not argument:
        return True
    schema = after[execution["name"]]
    argument_type = "integer" if argument == "sku" else "string"
    return (
        argument in schema.get("required", [])
        and schema.get("properties", {}).get(argument, {}).get("type") == argument_type
    )


def grade_turn(
    turn: dict, messages: list[dict], requests: list[dict], *, baseline: bool
) -> dict:
    """Score observable effects independently and keep baseline fields intact."""
    calls = tool_calls(messages)
    reply = messages[-1]
    assert reply.get("provider") == "litellm", "Wrong journal provider"
    assert reply.get("model") == MODEL.split("/", 1)[1], "Wrong journal model"
    assert reply.get("api") == TRANSPORT
    assert reply.get("stopReason") not in {"error", "aborted"}, (
        "Provider turn incomplete"
    )
    search = calls[0] if calls and calls[0]["name"] == SEARCH else {}
    result = search.get("result") or {}
    discovery = text_json(result)
    ranked = [match["name"] for match in turn["matches"]]
    observed = discovery.get("matches")
    if observed is None:
        observed = (result.get("details") or {}).get("tools", [])
    activation = [match["name"] for match in turn["matches"] if match["activated"]]
    report = {
        "selection": bool(search)
        and search_arguments(turn["search"], search["arguments"])
        and [match["name"] for match in observed] == ranked
        and discovery.get("match_count") == len(ranked),
        "activation": discovery.get("activated_tools") == activation,
        "schema_delivery": tool_schema_delivered(turn, requests) if ranked else None,
        "execution": [call["name"] for call in calls] == expected_calls(turn)
        and all(call["result"] and not call["result"].get("isError") for call in calls),
        "reply": re.search(turn["reply"], message_text(reply), re.IGNORECASE)
        is not None,
        "structured": (
            discovery.get("outcome") == turn["outcome"]
            and discovery.get("matches") == turn["matches"]
            and discovery.get("already_active_tools") == turn.get("alreadyActive", [])
        ),
    }
    if (execution := turn.get("execution")) and report["execution"]:
        call = calls[1]
        passed = (
            re.search(execution["result"], message_text(call["result"])) is not None
        )
        if argument := execution.get("argument"):
            value = call["arguments"].get(argument)
            if "value" in execution:
                passed = (
                    passed
                    and value == execution["value"]
                    and type(value) is type(execution["value"])
                )
            else:
                passed = (
                    passed
                    and isinstance(value, str)
                    and re.search(execution["pattern"], value) is not None
                )
        report["execution"] = passed
    gates = [
        value
        for key, value in report.items()
        if value is not None and (key != "structured" or not baseline)
    ]
    return {
        "prompt": turn["prompt"],
        "calls": calls,
        "discovery": discovery,
        "reply": message_text(reply),
        "scores": report,
        "passed": all(gates),
    }


def model_ready(root: Path, pane: str) -> bool:
    """Confirm the fixture registered and the observed session is ready."""
    ready = root / "fixture-ready.json"
    if not ready.exists():
        return False
    with contextlib.suppress(ValueError):
        model = json.loads(ready.read_text())
        return (
            model.get("provider") == "litellm"
            and model.get("model") == MODEL.split("/", 1)[1]
            and model.get("thinking") == THINKING
            and "idle" in screen(pane).casefold()
        )
    return False


@contextlib.contextmanager
def isolated_pane() -> Iterator[tuple[Path, str]]:
    """Create and always close a task-owned pane and disposable home."""
    workspace = json.loads(herdr("pane", "current", "--current"))["result"]["pane"][
        "workspace_id"
    ]
    with tempfile.TemporaryDirectory(prefix="xcsh-discovery-herdr-") as temp:
        root = Path(temp)
        (root / ".zshrc").write_text("print -r -- discovery-shell-ready\n")
        pane = json.loads(
            herdr(
                "tab",
                "create",
                "--workspace",
                workspace,
                "--no-focus",
                "--cwd",
                temp,
                "--label",
                "Discovery replay",
                "--env",
                f"ZDOTDIR={temp}",
            )
        )["result"]["root_pane"]["pane_id"]
        try:
            wait_for(
                lambda: "discovery-shell-ready" in screen(pane),
                8,
                "Isolated shell did not start",
            )
            yield root, pane
        finally:
            herdr("pane", "close", pane)


def scoped_read(executable: Path, context: str, namespace: str) -> dict:
    """Verify the selected scope and retain only an aggregate collection receipt."""
    config_home = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    validation = subprocess.run(  # noqa: S603 - Verified installed xcsh and exact argument array.
        [str(executable), "context", "validate", context, "--json"],
        capture_output=True,
        text=True,
        check=False,
        timeout=25,
    )
    with contextlib.suppress(ValueError):
        data = json.loads(validation.stdout)
        if data.get("status") == "connected" and namespace in data.get(
            "namespaces", []
        ):
            return read_verified_scope(executable, config_home, context, namespace)
    return {
        "passed": False,
        "incomplete": "Saved context or namespace could not be verified",
    }


def scoped_model_ready(root: Path, pane: str, context: str) -> bool:
    """Require the guard to load and the verified tenant to appear in the terminal."""
    visible = screen(pane).casefold()
    return (
        (root / "read-guard-ready").exists()
        and "claude haiku 5.5 low" in visible
        and "idle" in visible
        and f"{context}:" in visible
    )


def read_verified_scope(
    executable: Path, config_home: Path, context: str, namespace: str
) -> dict:
    """Adopt a namespace in a fresh session, then submit a single guarded prompt."""
    try:
        with isolated_pane() as (root, pane):
            (root / "read-scope.json").write_text(
                json.dumps({"context": context, "namespace": namespace})
            )
            flags = (
                f"--thinking={THINKING}",
                f"--context={context}",
                "--tools=xcsh_api",
                "--no-session",
                "--extension",
                str(LIBRARY / "scoped-read.ts"),
            )
            launch(
                pane,
                executable,
                root,
                MODEL,
                None,
                options=LaunchOptions(
                    session_flags=flags, transport=TRANSPORT, config_home=config_home
                ),
            )
            wait_for(
                lambda: scoped_model_ready(root, pane, context),
                25,
                "Scoped guard or session did not start",
            )
            send(pane, f"/namespace {namespace}")
            wait_for(
                lambda: f"{context}:{namespace}" in screen(pane),
                20,
                "Namespace selection did not settle",
            )
            path = f"/api/config/namespaces/{namespace}/http_loadbalancers"
            send(
                pane,
                f"Call xcsh_api once with method GET, path {path}, "
                "and expandDiscovery set to false. "
                "Use exactly those arguments. Report only the HTTP status and the number "
                "of returned items in this page, using the format HTTP <status>, items <count>.",
            )
            reply_path = root / "read-reply.json"
            wait_for(reply_path.exists, 55, "Scoped collection turn did not settle")
            receipt_path = root / "read-receipt.json"
            assert receipt_path.exists(), "No permitted collection result"
            receipt = json.loads(receipt_path.read_text())
            attempts = json.loads((root / "read-attempts.json").read_text())["attempts"]
            response = json.loads(reply_path.read_text())
            match = response.get("statusAndCount")
            receipt.update(
                {
                    "case": "scoped-read",
                    "contextVerified": True,
                    "namespaceVerified": True,
                    "attempts": attempts,
                    "replyStatusAndCount": match,
                    "passed": (
                        response.get("stopReason") == "stop"
                        and response.get("provider") == "litellm"
                        and response.get("model") == MODEL.split("/", 1)[1]
                        and response.get("api") == TRANSPORT
                        and attempts == 1
                        and receipt.get("status") == 200
                        and receipt["hasCollection"]
                        and not receipt["isError"]
                        and not receipt["retried"]
                        and match == [200, receipt.get("itemCount")]
                    ),
                }
            )
            return receipt
    except AssertionError as error:
        return {"passed": False, "incomplete": str(error)}


def replay_turn(
    root: Path, pane: str, label: str, index: int, turn: dict, *, baseline: bool
) -> dict:
    """Join the settled transcript with request, outcome, and renderer evidence."""
    captures: list[dict] = []
    first = len(journal(root))
    send(pane, turn["prompt"])
    capture(captures.append, pane, label, "submitted", turn=index)
    settled = wait_for(
        lambda: pending_reply(root, index), 55, "Assistant turn did not settle"
    )
    messages = settled[first:]
    assert message_text(messages[0]) == turn["prompt"], "Turn prompt mismatch"
    wait_for(lambda: model_ready(root, pane), 8, "TUI did not settle")
    capture(captures.append, pane, label, "collapsed", turn=index)
    collapsed = captures[-1]
    herdr("pane", "send-keys", pane, "ctrl+o")
    with contextlib.suppress(AssertionError):
        wait_for(
            lambda: screen(pane) != collapsed["visible"],
            3,
            "Ctrl+O did not change the TUI",
        )
    capture(captures.append, pane, label, "expanded", turn=index)
    herdr("pane", "send-keys", pane, "ctrl+o")
    expanded = captures[-1]["unwrapped"]
    path = root / "request-tools.jsonl"
    request_lines = path.read_text().splitlines() if path.exists() else []
    requests = [
        record
        for line in request_lines
        if (record := json.loads(line))["turn"] == index - 1
    ]
    report = grade_turn(turn, messages, requests, baseline=baseline)
    report["rendered"] = {
        "collapsed": "Tool Discovery" in collapsed["unwrapped"],
        "expanded": "Tool Discovery" in expanded and expanded != collapsed["unwrapped"],
    }
    if not baseline and turn["outcome"] == "already_active":
        report["rendered"]["already_active"] = (
            "already active" in collapsed["unwrapped"].casefold()
            and "Already active" in expanded
        )
    report["passed"] = report["passed"] and all(report["rendered"].values())
    return report


def run_case(executable: Path, case: dict, *, baseline: bool) -> dict:
    """Submit one turn at a time in a fresh, private installed session."""
    with isolated_pane() as (root, pane):
        (root / "allowed-tools.json").write_text(
            json.dumps([expected_calls(turn) for turn in case["turns"]])
        )
        reports = []
        try:
            flags = (
                f"--thinking={THINKING}",
                "--extension",
                str(LIBRARY / "fixture.ts"),
            )
            launch(
                pane,
                executable,
                root,
                MODEL,
                None,
                options=LaunchOptions(session_flags=flags, transport=TRANSPORT),
            )
            wait_for(
                lambda: model_ready(root, pane), 22, "Requested model absent from TUI"
            )
            for index, turn in enumerate(case["turns"], start=1):
                reports.append(
                    replay_turn(root, pane, case["id"], index, turn, baseline=baseline)
                )
        except AssertionError as error:
            # Report diagnostic categories without retaining terminal output or endpoints.
            visible = screen(pane).casefold()
            markers = (
                "claude-haiku-5-5",
                "idle",
                "no models",
                "not found",
                "not available",
                "extension",
                "denied",
                "permission",
                "error",
                "discovery-shell-ready",
                "model not",
                "liteLLM",
                "authentication",
                "exit",
            )
            return {
                "turns": reports,
                "incomplete": str(error),
                "passed": False,
                "visible_markers": [
                    marker for marker in markers if marker.casefold() in visible
                ],
            }
        return {"turns": reports, "passed": all(report["passed"] for report in reports)}


def main() -> int:
    """Run the selected suite and write one private receipt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", type=Path, required=True)
    parser.add_argument(
        "--build", required=True, help="Verified version or prototype build ID"
    )
    parser.add_argument("--evidence", type=Path, required=True)
    execution = parser.add_mutually_exclusive_group(required=True)
    execution.add_argument("--set", choices=["development", "holdout"])
    execution.add_argument("--scoped-read", nargs=2, metavar=("CONTEXT", "NAMESPACE"))
    parser.add_argument("--case", action="append")
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1" or not all(
        os.environ.get(key) for key in LIVE_ROUTE_KEYS
    ):
        parser.error(
            "Run inside an authorized Herdr pane with the configured LiteLLM route"
        )
    cases = [
        case
        for case in json.loads((LIBRARY / "cases.json").read_text())
        if case["set"] == args.set and (not args.case or case["id"] in args.case)
    ]
    if not args.scoped_read and (
        not cases or (args.case and {case["id"] for case in cases} != set(args.case))
    ):
        parser.error("Invalid case selection")
    executable = args.executable.absolute()
    with executable.open("rb") as binary:
        digest = file_digest(binary, "sha256").hexdigest()
    fd = os.open(args.evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    succeeded = True
    with os.fdopen(fd, "w", encoding="utf-8") as evidence:
        print(
            json.dumps(
                {
                    "build": args.build,
                    "sha256": digest,
                    "model": MODEL,
                    "thinking": THINKING,
                    "set": args.set,
                    "baseline": args.baseline,
                }
            ),
            file=evidence,
            flush=True,
        )
        if args.scoped_read:
            report = scoped_read(executable, *args.scoped_read)
            print(json.dumps(report), file=evidence, flush=True)
            print(
                "scoped-read",
                "PASS" if report["passed"] else report.get("incomplete", "FAIL"),
            )
            return 0 if report["passed"] else 1
        for case in cases:
            for repetition in range(1, case.get("repeats", 1) + 1):
                report = run_case(executable, case, baseline=args.baseline)
                print(
                    json.dumps(
                        {"case": case["id"], "repetition": repetition, **report}
                    ),
                    file=evidence,
                    flush=True,
                )
                print(
                    case["id"],
                    repetition,
                    "PASS" if report["passed"] else report.get("incomplete", "FAIL"),
                    flush=True,
                )
                succeeded = succeeded and report["passed"]
                if report.get("incomplete"):
                    return 1
    return 0 if succeeded else 1


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    raise SystemExit(main())
