# ruff: noqa: EM101, N802, PLR2004, S101, T201, TRY003
"""Verify the Plan Mode prose-to-picker recovery with a loopback Responses provider."""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import shlex
import tempfile
import threading
import time
from functools import partial
from pathlib import Path
from typing import TypedDict, cast

from ai_assistant_herdr import (
    FixtureHandler,
    FixtureServer,
    executable_version,
    herdr,
    screen,
    wait_for,
)
from xcsh_release_herdr import journal, send, server_event

FAMILY = "litellm/openai"
MODELS = ("gpt-6-luna", "gpt-5.6-terra", "gpt-6.2-sol")

TOOL = "request_user_input"
CALL = "call_fixture_choices"
PROMPT = "Plan the synthetic report."


class Option(TypedDict):
    """One available picker choice."""

    label: str
    description: str


class Question(TypedDict):
    """Wire arguments for one blocking question."""

    id: str
    header: str
    question: str
    options: list[Option]


class ResponseInput(TypedDict, total=False):
    """Fields examined on the provider's transcript items."""

    role: str
    type: str
    content: list[dict[str, str]]
    call_id: str
    output: str


class ProviderRequest(TypedDict):
    """Fields used to verify composition and exact tool choice."""

    tools: list[dict[str, str]]
    tool_choice: dict[str, str]
    input: list[ResponseInput]


class QuestionFixture(FixtureServer):
    """Capture the requests for this fixture."""

    def __init__(self, root: Path) -> None:
        """Bind the HTTPS provider to one disposable profile."""
        self.requests: list[ProviderRequest] = []
        super().__init__(root, QuestionResponses)


QUESTIONS: list[Question] = [
    {
        "id": field.lower(),
        "header": field,
        "question": f"Which {field.lower()} should I use?",
        "options": [
            {"label": label, "description": detail} for label, detail in options
        ],
    }
    for field, options in [
        (
            "Format",
            [("Compact", "Summary only."), ("Detailed", "Include the appendix.")],
        ),
        (
            "Audience",
            [
                ("Engineers", "Use technical language."),
                ("Managers", "Summarize impacts."),
            ],
        ),
        ("Timing", [("Daily", "Publish daily."), ("Weekly", "Publish weekly.")]),
    ]
]
DRAFT = (
    "\n\n".join(
        question["question"]
        + "\n"
        + "\n".join(
            f"- **{letter}. {option['label']}** — {option['description']}"
            for letter, option in zip("AB", question["options"], strict=True)
        )
        for question in QUESTIONS
    )
    + "\n\nPlease reply with your choices."
)
PLAN = "Publish a detailed report for engineers weekly."


def response_item(number: int) -> dict:
    """Build the assistant item expected at each request boundary."""
    if number == 2:
        return {
            "type": "function_call",
            "id": "fc_fixture",
            "call_id": CALL,
            "name": TOOL,
            "arguments": json.dumps({"questions": QUESTIONS}),
            "status": "completed",
        }
    text = DRAFT if number == 1 else f"<proposed_plan>\n{PLAN}\n</proposed_plan>"
    return {
        "type": "message",
        "id": f"msg_fixture_{number}",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": text}],
    }


class QuestionResponses(FixtureHandler):
    """Emit prose first, a waiting question second, and a proposal after the answer."""

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        """Advertise a complete synthetic model family on the loopback catalog."""
        if self.path != "/v1/models":
            self.reply(404, b"{}")
            return
        self.reply(
            200, json.dumps({"data": [{"id": model} for model in MODELS]}).encode()
        )

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        """Capture one provider request and deliver its scripted response."""
        if self.path != "/v1/responses":
            self.reply(404, b"{}")
            return
        request: ProviderRequest = json.loads(
            self.rfile.read(int(self.headers["Content-Length"]))
        )
        server = cast("QuestionFixture", self.server)
        with server.lock:
            server.requests.append(request)
            number = len(server.requests)
        if number > 3:
            self.reply(400, b"{}")
            return

        item = response_item(number)
        start = dict(item)
        if number == 2:
            start["arguments"] = ""
            updates = [
                server_event(
                    "response.function_call_arguments.delta",
                    output_index=0,
                    delta=item["arguments"],
                )
            ]
        else:
            start["content"] = []
            updates = [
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
                    delta=item["content"][0]["text"],
                ),
            ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        with contextlib.suppress(OSError):
            self.wfile.write(
                b"".join(
                    [
                        server_event(
                            "response.output_item.added", output_index=0, item=start
                        ),
                        *updates,
                        server_event(
                            "response.output_item.done", output_index=0, item=item
                        ),
                        server_event(
                            "response.completed",
                            response={
                                "id": f"resp_fixture_{number}",
                                "status": "completed",
                                "output": [item],
                            },
                        ),
                    ]
                )
            )


def launch(
    pane: str,
    root: Path,
    executable: Path,
    fixture: QuestionFixture,
    *,
    cwd: Path | None = None,
    tools: str = "read,request_user_input",
) -> None:
    """Bind the isolated session and its synthetic model receipts to loopback."""
    agent = root / "agent"
    agent.mkdir()
    (root / "sessions").mkdir()
    catalog = fixture.url + "/v1"
    messages = fixture.url + "/anthropic"
    key = "synthetic-plan-fixture"

    def digest(*parts: str) -> str:
        return hashlib.sha256(
            json.dumps(parts, separators=(",", ":")).encode()
        ).hexdigest()

    def write(path: Path, value: dict) -> None:
        path.write_text(json.dumps(value), encoding="utf-8")

    write(
        agent / "config.yml",
        {
            "modelProviderAllowlist": ["litellm"],
            "startup": {"checkUpdate": False},
            "marketplace": {"autoUpdate": "off"},
            "compaction": {"enabled": False},
            "retry": {"enabled": False},
        },
    )
    write(
        agent / "models.yml",
        {
            "configVersion": 2,
            "providers": {
                "litellm": {
                    "baseUrl": catalog,
                    "apiKey": key,
                    "api": "openai-completions",
                    "discovery": {"type": "openai-compat", "baseUrl": catalog},
                },
                "anthropic": {
                    "baseUrl": messages,
                    "apiKey": key,
                    "api": "anthropic-messages",
                },
            },
        },
    )
    receipts = agent / "litellm-audit" / digest(catalog, catalog, messages, key)
    receipts.mkdir(parents=True)
    for model in MODELS:
        write(
            receipts / f"{digest(model)}.json",
            {
                "id": model,
                "version": 1,
                "checkedAt": int(time.time() * 1000),
                "base": digest(catalog),
                "status": "agent",
                "transport": "openai-responses",
            },
        )

    command = [
        "env",
        "-i",
        f"HOME={root}",
        f"PATH={os.environ['PATH']}",
        "TERM=xterm-256color",
        f"NODE_EXTRA_CA_CERTS={fixture.trust}",
        f"PI_CODING_AGENT_DIR={agent}",
        f"XDG_CONFIG_HOME={root / 'config'}",
        f"XDG_DATA_HOME={root / 'data'}",
        f"XDG_CACHE_HOME={root / 'cache'}",
        f"XDG_STATE_HOME={root / 'state'}",
        str(executable),
        "--model-family",
        FAMILY,
        "--thinking=low",
        f"--cd={cwd or root}",
        f"--session-dir={root / 'sessions'}",
        "--no-extensions",
        "--no-lsp",
        "--no-skills",
        "--no-rules",
        "--no-memories",
        "--no-title",
        f"--tools={tools}",
    ]
    script = root / "launch.sh"
    script.write_text("exec " + shlex.join(command) + "\n", encoding="utf-8")
    herdr("pane", "run", pane, f"/bin/sh {shlex.quote(str(script))}")


def replay(pane: str, root: Path, executable: Path, fixture: QuestionFixture) -> None:
    """Answer through the picker and correlate the proposal with the same turn."""
    launch(pane, root, executable, fixture)
    wait_for(
        lambda: "OpenAI · LiteLLM" in screen(pane) and "idle" in screen(pane),
        25,
        "Fixture model family did not start",
    )
    send(pane, f"/plan {PROMPT}")
    wait_for(
        lambda: "Format · 1 of 3" in screen(pane), 40, "The first picker did not open"
    )

    with fixture.lock:
        requests = fixture.requests.copy()
    assert len(requests) == 2, "The picker must follow exactly one correction"
    first, correction = requests
    assert TOOL in {tool.get("name") for tool in first["tools"]}
    assert correction["tool_choice"] == {"type": "function", "name": TOOL}
    assert any(
        item.get("role") == "assistant"
        and any(part.get("text") == DRAFT for part in item.get("content", []))
        for item in correction["input"]
    ), "The correction must receive the original prose as assistant context"

    def question_visible(position: int) -> bool:
        return f"{position} of 3" in screen(pane)

    for position, choice in enumerate(("down", None, "down"), start=1):
        wait_for(
            partial(question_visible, position),
            8,
            f"Question {position} did not appear",
        )
        if choice:
            herdr("pane", "send-keys", pane, choice)
        herdr("pane", "send-keys", pane, "enter")
    wait_for(
        lambda: "Implement this plan?" in screen(pane),
        25,
        "The proposal did not arrive",
    )

    with fixture.lock:
        assert len(fixture.requests) == 3, (
            "The picker must continue the original turn once"
        )
        continuation = fixture.requests[2]
    outputs = [
        item
        for item in continuation["input"]
        if item.get("type") == "function_call_output"
    ]
    assert len(outputs) == 1
    assert outputs[0]["call_id"] == CALL
    selected = json.loads(outputs[0]["output"])["answers"]
    assert {field: data["answers"] for field, data in selected.items()} == {
        "format": ["Detailed"],
        "audience": ["Engineers"],
        "timing": ["Weekly"],
    }
    messages = journal(root)
    assert len([message for message in messages if message["role"] == "user"]) == 1
    assert sum(message.get("toolName") == TOOL for message in messages) == 1
    transcript = json.dumps(messages)
    assert PLAN in transcript
    assert "Please reply with your choices." not in transcript


def main() -> None:
    """Create and release a dedicated pane, profile, and provider fixture."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("executable", type=Path)
    executable = parser.parse_args().executable.absolute()
    if os.environ.get("HERDR_ENV") != "1":
        raise SystemExit("Run from a managed Herdr pane.")
    version = executable_version(executable)
    with (
        tempfile.TemporaryDirectory(prefix="xcsh-plan-question-") as temporary,
        QuestionFixture(Path(temporary)) as fixture,
    ):
        root = Path(temporary)
        (root / ".zshrc").write_text(
            "print -r -- plan-fixture-shell-ready\n", encoding="utf-8"
        )
        (root / "data" / "xcsh").mkdir(parents=True)
        pane = json.loads(herdr("pane", "current", "--current"))["result"]["pane"][
            "pane_id"
        ]
        layout = json.loads(herdr("pane", "layout", "--pane", pane))["result"]["layout"]
        width = next(
            item["rect"]["width"] for item in layout["panes"] if item["pane_id"] == pane
        )
        pane = json.loads(
            herdr(
                "pane",
                "split",
                "--pane",
                pane,
                "--no-focus",
                "--cwd",
                temporary,
                "--env",
                f"ZDOTDIR={temporary}",
                "--direction",
                "right" if width >= 140 else "down",
            )
        )["result"]["pane"]["pane_id"]
        thread = threading.Thread(target=fixture.serve_forever, daemon=True)
        thread.start()
        try:
            wait_for(
                lambda: "plan-fixture-shell-ready" in screen(pane),
                8,
                "Fixture shell did not start",
            )
            replay(pane, root, executable, fixture)
        except AssertionError as error:
            message = (
                f"{error} ({len(fixture.requests)} provider requests)\n{screen(pane)}"
            )
            raise AssertionError(message) from error
        finally:
            try:
                herdr("pane", "close", pane)
            finally:
                fixture.shutdown()
                thread.join()
    print(f"{version}: one named correction, three answers, one same-turn proposal")


if __name__ == "__main__":
    main()
