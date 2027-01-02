# ruff: noqa: N802, PLR2004, S101, T201
"""Replay Plan Mode approval controls through Herdr with a loopback provider."""

from __future__ import annotations

import argparse
import json
import os
import tempfile
import threading
from contextlib import suppress
from pathlib import Path
from typing import cast

from ai_assistant_herdr import (
    FixtureHandler,
    FixtureServer,
    executable_version,
    herdr,
    screen,
    wait_for,
)
from plan_question_herdr import MODELS, launch
from xcsh_release_herdr import request_text, send, server_event

CORPUS = (
    Path(__file__).resolve().parents[3]
    / "research/benchmarks/uat-matrix/corpora/plan-mode.json"
)
RESULT = "The disposable status file was saved."
RETRY = "Please retry the approved plan."
REVIEW = "Implement this plan?"


class PlanFixture(FixtureServer):
    """Record the exact proposal and approval requests for one case."""

    def __init__(self, root: Path, case: dict) -> None:
        """Start the existing loopback TLS fixture with the approval scripts."""
        super().__init__(root, PlanResponses)
        self.requests: list[dict] = []
        self.case = case
        self.error: str | None = None
        initial_line = case.get("initialLine", "backup pending")
        final_line = case.get("finalLine", "backup verified")
        self.initial_plan = f"Write status.txt with the single line {initial_line}."
        self.revised_plan = f"Write status.txt with the single line {final_line}."
        self.expected = final_line + "\n"

    def reply_to(self, index: int, request: dict) -> dict | None:
        """Emit only the declared case's next response and check admission."""
        text = request_text(request)
        guard = self.case["id"] == "planning-write-guard"
        if index == 1:
            assert text == self.case["prompt"], "First prompt was changed"
            if guard:
                return write_call("backup pending\n")
            plan = (
                self.revised_plan
                if self.case["id"] == "empty-work-response"
                else self.initial_plan
            )
        elif self.case.get("revision") == text:
            assert index == 2, "Revision arrived outside Plan Mode"
            plan = self.revised_plan
        elif request["input"][-1].get("type") == "function_call_output":
            if not guard:
                return message(RESULT)
            assert index == 2
            assert (
                "file modifications are not allowed" in request["input"][-1]["output"]
            )
            plan = self.initial_plan
        else:
            assert text in ("Implement the plan.", RETRY), "Unexpected work prompt"
            assert self.revised_plan in json.dumps(request["input"]), (
                "Approved revision missing"
            )
            assert "write" in {tool.get("name") for tool in request["tools"]}, (
                "Execution write tool is missing"
            )
            if self.case["id"] == "empty-work-response" and index == 2:
                return None
            return write_call(self.expected)
        return message(f"<proposed_plan>\n{plan}\n</proposed_plan>")


def write_call(content: str) -> dict:
    """Build one ordinary file write on the approved run workspace."""
    return {
        "type": "function_call",
        "id": "fc_fixture_status",
        "call_id": "call_fixture_status",
        "name": "write",
        "arguments": json.dumps({"path": "status.txt", "content": content}),
        "status": "completed",
    }


def message(text: str) -> dict:
    """Build one completed text item on the loopback Responses stream."""
    return {
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text}],
    }


class PlanResponses(FixtureHandler):
    """Route model discovery and the selected scenario to loopback."""

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        """Advertise model aliases used by the existing fixture."""
        self.reply(
            200, json.dumps({"data": [{"id": model} for model in MODELS]}).encode()
        )

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        """Stream a plan, an ordinary write action, or a blank response."""
        if self.path != "/v1/responses":
            self.reply(404, b"{}")
            return
        fixture = cast("PlanFixture", self.server)
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with fixture.lock:
            fixture.requests.append(request)
            index = len(fixture.requests)
            try:
                item = fixture.reply_to(index, request)
            except AssertionError as error:
                fixture.error = str(error)
                self.reply(400, b"{}")
                return

        updates = []
        if item is not None:
            item.setdefault("id", f"msg_fixture_{index}")
            if item["type"] == "function_call":
                start = dict(item, arguments="")
                updates = [
                    server_event(
                        "response.function_call_arguments.delta",
                        output_index=0,
                        delta=item["arguments"],
                    )
                ]
            else:
                start = dict(item, content=[])
                part = {"type": "output_text", "text": ""}
                updates = [
                    server_event(
                        "response.content_part.added",
                        output_index=0,
                        content_index=0,
                        part=part,
                    ),
                    server_event(
                        "response.output_text.delta",
                        output_index=0,
                        content_index=0,
                        delta=item["content"][0]["text"],
                    ),
                ]
            updates = [
                server_event("response.output_item.added", output_index=0, item=start),
                *updates,
                server_event("response.output_item.done", output_index=0, item=item),
            ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        with suppress(OSError):
            self.wfile.write(
                b"".join(
                    [
                        *updates,
                        server_event(
                            "response.completed",
                            response={
                                "id": f"resp_fixture_{index}",
                                "status": "completed",
                                "output": [item] if item else [],
                            },
                        ),
                    ]
                )
            )


def headers(root: Path) -> dict[Path, dict]:
    """Read persisted session identities independently of the pane."""
    journals = {}
    for file in (root / "sessions").glob("*.jsonl"):
        lines = file.read_text(encoding="utf-8").splitlines()
        if lines:
            with suppress(json.JSONDecodeError):
                header = json.loads(lines[0])
                if header.get("type") == "session":
                    journals[file] = header
    return journals


def keys(pane: str, *pressed: str) -> None:
    """Select a real interactive control with logical keys."""
    herdr("pane", "send-keys", pane, *pressed)


def replay(pane: str, root: Path, fixture: PlanFixture, action: str) -> dict:
    """Verify proposal, review, automatic execution, and independent readback."""
    workspace = root / "work"
    path = workspace / "status.txt"

    def seen(text: str, previous: str = "") -> str:
        def observed() -> str:
            assert fixture.error is None, fixture.error
            visible = screen(pane)
            return visible if visible != previous and text in visible else ""

        return cast(
            "str", wait_for(observed, 35, f"Expected {text!r} in the visible viewport")
        )

    start = seen("idle")
    send(pane, "/plan " + fixture.case["prompt"])
    offered = seen(REVIEW, start)
    assert not list(workspace.iterdir()), "Planning changed the fixture workspace"
    before = headers(root)
    assert len(before) == 1, "Proposal must be persisted in one source journal"

    if action == "cancel":
        request_count = 2 if fixture.case["id"] == "planning-write-guard" else 1
        keys(pane, "esc")
        wait_for(lambda: REVIEW not in screen(pane), 8, "Review did not close")
        assert len(fixture.requests) == request_count
        assert not path.exists()
        return {"approval": "cancel", "requests": request_count, "result": "pass"}

    if revision := fixture.case.get("revision"):
        keys(pane, "down", "down", "enter")
        wait_for(
            lambda: REVIEW not in screen(pane),
            8,
            "Stay in Plan mode did not close the review",
        )
        assert len(fixture.requests) == 1
        assert not list(workspace.iterdir())
        send(pane, revision)
        seen(REVIEW, offered)
        assert len(fixture.requests) == 2
        assert not list(workspace.iterdir())

    first_work = len(fixture.requests)
    if action == "fresh":
        keys(pane, "down")
    keys(pane, "enter")
    wait_for(
        lambda: len(fixture.requests) > first_work,
        25,
        "Approval did not submit a work turn",
    )
    assert request_text(fixture.requests[first_work]) == "Implement the plan."
    if fixture.case["id"] == "empty-work-response":
        seen("provider completed without an answer")
        assert len(fixture.requests) == first_work + 1
        assert not path.exists()
        send(pane, RETRY)
    seen(RESULT)
    assert path.read_text(encoding="utf-8") == fixture.expected
    assert {item.name for item in workspace.iterdir()} == {path.name}
    assert fixture.error is None, fixture.error

    after = headers(root)
    if action == "fresh":
        assert len(after) == 2
        source = next(iter(before))
        child = next(file for file in after if file != source)
        assert after[child].get("parentSession") in (
            str(source),
            str(source.resolve()),
            before[source]["id"],
        )
    else:
        assert before == after
    size = json.loads(herdr("pane", "layout", "--pane", pane))["result"]["layout"][
        "panes"
    ]
    rect = next(item["rect"] for item in size if item["pane_id"] == pane)
    return {
        "approval": action,
        "requests": len(fixture.requests),
        "lineage": len(after),
        "viewport": [rect["width"], rect["height"]],
        "result": "pass",
    }


def run(executable: Path, case: dict, action: str) -> dict:
    """Open and close only the pane and state owned by this replay."""
    with tempfile.TemporaryDirectory(prefix="xcsh-plan-matrix-") as temporary:
        root = Path(temporary)
        (root / "work").mkdir()
        (root / "data" / "xcsh").mkdir(parents=True)
        current = json.loads(herdr("pane", "current", "--current"))["result"]["pane"][
            "pane_id"
        ]
        pane = json.loads(
            herdr(
                "pane",
                "split",
                "--pane",
                current,
                "--no-focus",
                "--cwd",
                str(root / "work"),
                "--direction",
                "down",
                "--ratio",
                "0.70",
            )
        )["result"]["pane"]["pane_id"]
        with PlanFixture(root, case) as fixture:
            thread = threading.Thread(target=fixture.serve_forever, daemon=True)
            thread.start()
            try:
                launch(
                    pane,
                    root,
                    executable,
                    fixture,
                    cwd=root / "work",
                    tools="read,write,request_user_input",
                )
                return replay(pane, root, fixture, action)
            except AssertionError as error:
                msg = f"{case['id']} / {action}: {error} ({len(fixture.requests)} provider requests)\n{screen(pane)}"
                raise AssertionError(msg) from error
            finally:
                try:
                    herdr("pane", "close", pane)
                finally:
                    fixture.shutdown()
                    thread.join()


def main() -> None:
    """Run the maintained local fixture cases against one verified executable."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    parser.add_argument(
        "--case",
        choices=(
            "approval-revision",
            "approval-cancel",
            "empty-work-response",
            "planning-write-guard",
        ),
    )
    parser.add_argument(
        "--holdout",
        action="store_true",
        help="Run the reserved cases after the development replay",
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        msg = "Run from a managed Herdr pane."
        raise SystemExit(msg)
    executable = args.executable.absolute()
    version = executable_version(executable)
    if args.holdout and args.case:
        parser.error("--holdout and --case are mutually exclusive")
    corpus_path = CORPUS.with_name("plan-mode-holdout.json") if args.holdout else CORPUS
    cases = json.loads(corpus_path.read_text(encoding="utf-8"))["cases"]
    for case in cases:
        case_id = case["id"]
        if (args.case and args.case != case_id) or (
            not args.holdout
            and case_id
            not in (
                "approval-revision",
                "approval-cancel",
                "empty-work-response",
                "planning-write-guard",
            )
        ):
            continue
        actions = [action for action in case["approvals"] if action != "stay"]
        for action in actions:
            print(
                json.dumps(
                    {
                        "version": version,
                        "case": case_id,
                        **run(executable, case, action),
                    }
                ),
                flush=True,
            )


if __name__ == "__main__":
    main()
