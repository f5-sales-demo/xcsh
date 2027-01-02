#!/usr/bin/env python3
# ruff: noqa: EM101, PLR2004, S603, T201, TRY003
"""Replay PR #6738 through an installed xcsh prototype in a sibling Herdr pane.

Run from a managed pane in the intended Herdr session. The review checks an
already verified and installed signed candidate against the requested Git SHA.
It closes its own pane and deletes its disposable profiles on exit.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager, suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from typing import TYPE_CHECKING, Any

from ai_assistant_herdr import herdr, wait_for
from xcsh_release_herdr import message_text, server_event

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

MODELS = ["gpt-6-luna", "gpt-5.6-terra", "gpt-6.2-sol"]
FIRST = "Why are some stellar spectra redshifted?"
QUEUED = "Compare the effect with a blueshift."
COMPLETED = "Identify the synthetic exit fixture."
REPLY = "Synthetic Codex reply."
ORIGINAL = "Synthetic original Herdr transcript"
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
)
CONTINUE = "To continue this session, run:"
EXIT_NOTICE = "Exiting…"
EXIT_BUDGET = 0.1
DISPOSAL_HOLD_MS = 750


def require(condition: object, message: str) -> None:
    """Fail a review case with its observed discrepancy."""
    if not condition:
        raise RuntimeError(message)


def run(
    *args: str,
    cwd: Path | None = None,
    env: dict[str, str] | None = None,
    input_text: str | None = None,
) -> str:
    """Run the selected prototype with exact arguments."""
    result = subprocess.run(
        args,
        text=True,
        capture_output=True,
        timeout=45,
        check=False,
        cwd=cwd,
        env=env,
        input=input_text,
    )
    if result.returncode:
        raise RuntimeError(
            result.stderr.strip() or f"{args[0]} exited {result.returncode}"
        )
    return result.stdout


def digest(*parts: str) -> str:
    """Derive the qualification cache keys used by xcsh."""
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def verify_prototype(
    store: Path, head: str, launcher: Path | None
) -> tuple[Path, dict[str, Any]]:
    """Bind runtime execution to the installed candidate receipt and expected SHA."""
    selected = json.loads((store / "selection.json").read_text())["current"]
    receipt = json.loads((store / selected / "receipt.json").read_text())
    expected = receipt["identity"]
    require(
        expected["base_commit"] == head and expected["dirty"] is False,
        "Unexpected prototype source",
    )
    require(
        receipt["gates"]["macbook_smoke"] is True,
        "Prototype installation checks are incomplete",
    )
    launcher = launcher or store / "bin/xcsh-prototype"
    require(
        json.loads(run(str(launcher), "--prototype-identity")) == expected,
        "Prototype runtime identity differs",
    )
    return launcher, expected


class Pane:
    """Drive one disposable Herdr pane with logical keyboard events."""

    def __init__(self, pane_id: str) -> None:
        """Track the explicit pane ID and allocate fresh exit markers."""
        self.id = pane_id
        self.sequence = 0

    def call(self, operation: str, *args: str) -> str:
        """Target the owned pane."""
        return herdr("pane", operation, self.id, *args)

    def view(self, source: str = "visible") -> str:
        """Read the viewport or the unwrapped shell output."""
        return self.call(
            "read", "--source", source, "--lines", "160", "--format", "text"
        )

    def wait(self, text: str) -> None:
        """Wait for the current viewport to show the expected text."""
        wait_for(lambda: text in self.view(), 28, f"Missing {text!r} in Herdr")

    def wait_ready(self) -> None:
        """Wait for the configured provider and idle editor to be visible."""

        def ready() -> bool:
            view = self.view()
            return "OpenAI · LiteLLM" in view and any(
                line.startswith("╭─") and " idle " in line for line in view.splitlines()
            )

        wait_for(ready, 28, "The idle xcsh editor did not become visible")

    def key(self, key: str) -> None:
        """Send one logical key."""
        self.call("send-keys", key)

    def type(self, text: str) -> None:
        """Insert literal terminal input."""
        self.call("send-text", text)
        time.sleep(0.22)

    def submit(self, text: str) -> None:
        """Type the command and press Enter once."""
        self.type(text)
        self.key("enter")

    def notice_visible(self) -> bool:
        """Detect the shutdown label inside the visible composer border."""
        return any(
            line.startswith("╭─") and EXIT_NOTICE in line
            for line in self.view().splitlines()
        )

    def first_exit_frame(self) -> tuple[float, float]:
        """Sample the first visible frame, timing from before dispatching Enter."""
        self.type("/exit")
        start = time.monotonic()
        self.key("enter")
        while True:
            visible = self.notice_visible()
            elapsed = time.monotonic() - start
            if visible or elapsed >= EXIT_BUDGET:
                require(
                    visible and elapsed <= EXIT_BUDGET,
                    f"Exit frame missed {EXIT_BUDGET * 1000:.0f} ms budget ({elapsed * 1000:.1f} ms sampled)",
                )
                return start, elapsed
            time.sleep(0.005)

    def launch(self, arguments: str = "", transcript: str | None = None) -> str:
        """Launch the selected binary and wait for its interactive editor."""
        self.sequence += 1
        status = f"XCSH_REVIEW_EXIT_{os.getpid()}_{self.sequence}"
        command = "xcsh" + (" " + arguments if arguments else "")
        self.call("run", f'{command}; printf "\\n{status}=%s\\n" "$?"')
        self.wait_ready()
        if transcript:
            self.wait(transcript)
        time.sleep(0.5)
        return status

    def exit(self, status: str) -> list[str]:
        """Submit exit once and collect its summary after the shell regains control."""
        self.submit("/exit")
        return self.exit_output(status)

    def exit_output(self, status: str) -> list[str]:
        """Read the exit summary after the shell has recorded the exit code."""
        marker = status + "=0"

        def shell_output() -> str | None:
            view = self.view("recent-unwrapped")
            return view if marker in view.splitlines() else None

        observed = wait_for(shell_output, 28, f"Missing shell exit marker {marker}")
        if not isinstance(observed, str):
            raise TypeError("Expected unwrapped shell output")
        before = observed.rsplit(marker, 1)[0]
        return before.rstrip().rsplit("\n\n", 1)[-1].splitlines()


@contextmanager
def review_pane() -> Iterator[Pane]:
    """Split and reliably close a sibling pane without taking focus."""
    current = json.loads(herdr("pane", "current", "--current"))["result"]["pane"]
    layout = json.loads(herdr("pane", "layout", "--pane", current["pane_id"]))[
        "result"
    ]["layout"]
    rect = next(
        (
            item["rect"]
            for item in layout["panes"]
            if item["pane_id"] == current["pane_id"]
        ),
        None,
    )
    if rect is None:
        raise RuntimeError("Current pane is missing from the Herdr layout")
    direction = "right" if rect["width"] >= 100 else "down"
    result = json.loads(
        herdr("pane", "split", "--current", "--direction", direction, "--no-focus")
    )
    pane = Pane(result["result"]["pane"]["pane_id"])
    try:
        pane.call("rename", "xcsh exit review")
        yield pane
    except Exception:
        with suppress(AssertionError, OSError, subprocess.TimeoutExpired):
            print(pane.view()[-1400:], file=sys.stderr)
        raise
    finally:
        pane.call("close")


@contextmanager
def provider() -> Iterator[tuple[str, Callable[[], tuple[dict[str, bool], ...]]]]:
    """Serve only the fixture model catalog and two synthetic conversation turns."""
    requests: list[dict[str, bool]] = []
    lock = Lock()
    release = Event()

    class Handler(BaseHTTPRequestHandler):
        """Handle only synthetic catalog and completion requests."""

        def log_message(self, *_args: object) -> None:
            """Suppress request logging for the disposable provider."""

        def do_GET(self) -> None:  # pylint: disable=invalid-name
            """Advertise the synthetic model catalog."""
            if not self.path.endswith("/models"):
                self.send_error(404)
                return
            payload = json.dumps({"data": [{"id": model} for model in MODELS]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self) -> None:  # pylint: disable=invalid-name
            """Hold the interrupted response or return a completed synthetic turn."""
            if self.path != "/v1/responses":
                self.send_error(404)
                return
            body = self.rfile.read(
                int(self.headers.get("Content-Length", "0"))
            ).decode()
            held = FIRST in body and "<user-message>" not in body
            with lock:
                requests.append({"held": held, "queued": QUEUED in body})
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if held:
                release.wait(75)
                return

            message = {"type": "message", "id": "fixture-output", "role": "assistant"}
            with suppress(OSError):
                self.wfile.write(
                    server_event(
                        "response.output_item.added",
                        output_index=0,
                        item={**message, "content": []},
                    )
                    + server_event(
                        "response.output_item.done",
                        output_index=0,
                        item={
                            **message,
                            "content": [{"type": "output_text", "text": REPLY}],
                        },
                    )
                    + server_event(
                        "response.completed",
                        response={"id": "fixture-response", "status": "completed"},
                    )
                )

    def observations() -> tuple[dict[str, bool], ...]:
        with lock:
            return tuple(requests)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", observations
        finally:
            release.set()
            server.shutdown()
            thread.join()


class Fixture:
    """Own the independent application profile and session directory for a case."""

    def __init__(
        self,
        root: Path,
        launcher: Path,
        endpoint: str,
        *,
        custom: bool = False,
        hold_disposal: bool = False,
    ) -> None:
        """Seed the isolated model configuration and optional credential store."""
        self.root = root
        self.cwd = root / "project"
        self.agent = root / "agent"
        self.journals = root / "journals" if custom else self.agent / "sessions"
        for path in (self.cwd, self.agent, self.journals):
            path.mkdir(parents=True, mode=0o700, exist_ok=True)
        (self.agent / "config.yml").write_text(
            'autoResume: false\nstartup:\n  checkUpdate: false\nmarketplace:\n  autoUpdate: "off"\n'
            "routing:\n  defaultModelFamily: litellm/openai\n"
        )
        base = endpoint + "/v1"
        key = "synthetic-herdr-provider-key"
        qualifications = (
            self.agent
            / "litellm-audit"
            / digest(base, base, endpoint + "/anthropic", key)
        )
        qualifications.mkdir(parents=True)
        for model in MODELS:
            (qualifications / (digest(model) + ".json")).write_text(
                json.dumps(
                    {
                        "id": model,
                        "version": 1,
                        "checkedAt": int(time.time() * 1000),
                        "base": digest(base),
                        "status": "agent",
                        "transport": "openai-responses",
                    }
                )
            )
        (self.agent / "models.yml").write_text(
            json.dumps(
                {
                    "configVersion": 14,
                    "providers": {
                        "litellm": {
                            "baseUrl": base,
                            "api": "openai-completions",
                            "apiKey": key,
                            "discovery": {"type": "openai-compat", "baseUrl": base},
                        },
                        "anthropic": {
                            "baseUrl": endpoint,
                            "apiKey": "synthetic-anthropic-key",
                        },
                    },
                }
            )
        )
        self.env = {
            name: os.environ[name]
            for name in ("HOME", "PATH", "USER", "TERM", "LANG")
            if name in os.environ
        }
        self.env.update(
            {
                "HOME": str(root),
                "PI_CODING_AGENT_DIR": str(self.agent),
                "PI_CONFIG_DIR": "config",
                "TMPDIR": str(root),
                "XCSH_PROFILE_DISCOVERY": "0",
                "BASH_SILENCE_DEPRECATION_WARNING": "1",
                **{
                    f"XDG_{name.upper()}_HOME": str(root / f"xdg-{name}")
                    for name in ("config", "data", "cache", "state")
                },
            }
        )
        flags = [
            "--no-extensions",
            "--no-skills",
            "--no-tools",
            "--no-lsp",
            "--no-rules",
            "--no-memories",
            "--no-title",
        ]
        if custom:
            flags.extend(["--session-dir", str(self.journals)])
            run(
                str(launcher),
                "--mode",
                "rpc",
                *flags,
                cwd=self.cwd,
                env=self.env,
                input_text='{"type":"get_state"}\n',
            )
            with sqlite3.connect(self.agent / "agent.db") as db:
                require(
                    db.execute("SELECT count(*) FROM auth_credentials").fetchone()[0]
                    == 0,
                    "Fixture auth store is populated",
                )
                for name, secret in (
                    ("openai-codex", "synthetic-openai-key"),
                    ("litellm", key),
                ):
                    db.execute(
                        "INSERT INTO auth_credentials (provider, credential_type, data) VALUES (?, ?, ?)",
                        (
                            name,
                            "api_key",
                            json.dumps({"type": "api_key", "key": secret}),
                        ),
                    )
        self.ready = "XCSH_REVIEW_READY_" + root.name
        self.ended = "XCSH_REVIEW_ENDED_" + root.name
        if hold_disposal:
            extension = root / "hold-disposal.ts"
            write_shutdown_hold(extension, root / "disposal")
            flags[0:1] = ["--extension", str(extension)]
        rc = root / "acceptance.rc"
        rc.write_text(
            f'xcsh() {{ {shlex.quote(str(launcher))} "$@" {shlex.join(flags)}; }}\n'
            f'export PS1="{self.ready}> "\n'
        )
        args = [
            "/usr/bin/env",
            "-i",
            *(f"{k}={v}" for k, v in self.env.items()),
            "/bin/bash",
            "--noprofile",
            "--rcfile",
            str(rc),
            "-i",
        ]
        self.shell = root / "shell.sh"
        self.shell.write_text(
            f"cd {shlex.quote(str(self.cwd))} && {shlex.join(args)}\n"
        )

    def start_shell(self, pane: Pane) -> None:
        """Open an isolated shell in the owned pane."""
        pane.call(
            "run",
            f"/bin/sh {shlex.quote(str(self.shell))}; printf '\\n%s\\n' {self.ended}",
        )
        pane.wait(self.ready + ">")

    def end_shell(self, pane: Pane) -> None:
        """Return the owned pane to its original shell."""
        pane.call("run", "exit")
        wait_for(
            lambda: self.ended in pane.view("recent-unwrapped").splitlines(),
            28,
            "Fixture shell did not close",
        )

    def seed(self) -> Path:
        """Write a saved conversation and its disposable fork artifact."""
        path = self.journals / "herdr-review-original.jsonl"
        timestamp = "2026-01-01T00:00:00.000Z"
        rows = [
            {
                "type": "session",
                "version": 3,
                "id": "herdr-review-original",
                "title": "Original Herdr review",
                "cwd": str(self.cwd),
                "timestamp": timestamp,
            },
            {
                "type": "message",
                "id": "12345678",
                "parentId": None,
                "timestamp": timestamp,
                "message": {
                    "role": "user",
                    "content": ORIGINAL,
                    "timestamp": 1767225600000,
                },
            },
        ]
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        path.with_suffix("").mkdir()
        (path.with_suffix("") / "fork-proof.txt").write_text(
            "Synthetic fork artifact\n"
        )
        return path

    def sessions(self) -> dict[str, tuple[Path, list[dict[str, Any]]]]:
        """Read saved journals directly from the fixture store."""
        return {
            rows[0]["id"]: (path, rows)
            for path in sorted(self.journals.rglob("*.jsonl"))
            if (rows := [json.loads(line) for line in path.read_text().splitlines()])
        }

    def credential_providers(self) -> list[str]:
        """Read the active provider scopes from the isolated SQLite store."""
        with sqlite3.connect(self.agent / "agent.db") as db:
            return [
                row[0]
                for row in db.execute(
                    "SELECT provider FROM auth_credentials WHERE disabled_cause IS NULL ORDER BY provider"
                )
            ]


def messages(rows: list[dict], role: str) -> list[str]:
    """Read the text of persisted messages for the indicated role."""
    output = []
    for row in rows:
        message = row.get("message")
        if row["type"] != "message" or not message or message["role"] != role:
            continue
        output.append(message_text(message))
    return output


def resume_command(summary: list[str], target: str | Path) -> str:
    """Extract and identify the exact printed resume command."""
    commands = [
        line.strip() for line in summary if line.strip().startswith("xcsh resume ")
    ]
    require(
        len(commands) == 1 and CONTINUE in summary,
        f"Expected one resume hint, got {summary!r}",
    )
    require(
        shlex.split(commands[0]) == ["xcsh", "resume", str(target)],
        "Incorrect resume target",
    )
    return commands[0].removeprefix("xcsh ")


def write_shutdown_hold(extension: Path, marker: Path) -> None:
    """Hold session disposal via an ordinary test extension."""
    extension.write_text(
        f"""
export default function (pi) {{
    pi.on("session_shutdown", async () => {{
        await Bun.write({json.dumps(str(marker))}, "holding");
        await Bun.sleep({DISPOSAL_HOLD_MS});
        await Bun.write({json.dumps(str(marker))}, "released");
    }});
}}
"""
    )


def pane_dimensions(pane: Pane) -> tuple[int, int, int]:
    """Return the actual pane dimensions and enclosing layout width."""
    layout = json.loads(herdr("pane", "layout", "--pane", pane.id))["result"]["layout"]
    rect = next(item["rect"] for item in layout["panes"] if item["pane_id"] == pane.id)
    return rect["width"], rect["height"], layout["area"]["width"]


def narrow_pane(pane: Pane, columns: int) -> None:
    """Resize the right sibling to the requested test width."""
    for _ in range(4):
        width, _, layout_width = pane_dimensions(pane)
        if width == columns:
            return
        herdr(
            "pane",
            "resize",
            "--pane",
            pane.id,
            "--direction",
            "right" if width > columns else "left",
            "--amount",
            str(abs(width - columns) / (layout_width - 1)),
        )
    require(
        pane_dimensions(pane)[0] == columns,
        f"Could not resize Herdr pane to {columns} columns",
    )


def review_feedback(pane: Pane, fixture: Fixture, record: Callable[..., None]) -> None:
    """Measure three held exits and reopen the exact journal each time."""
    original = fixture.seed()
    marker = fixture.root / "disposal"
    command = "resume " + shlex.quote(str(original))
    initial_width, _, _ = pane_dimensions(pane)
    for attempt in range(1, 4):
        marker.unlink(missing_ok=True)
        status = pane.launch(command, ORIGINAL)
        if attempt == 3:
            narrow_pane(pane, 40)
        columns, rows, _ = pane_dimensions(pane)
        start, first = pane.first_exit_frame()
        wait_for(
            lambda: marker.is_file() and marker.read_text() == "holding",
            0.5,
            "Disposal hook did not start",
        )
        pane.key("enter")
        time.sleep(0.2)
        require(
            pane.notice_visible() and marker.read_text() == "holding",
            "Notice was absent during the disposal hold",
        )
        held = time.monotonic() - start
        command = resume_command(pane.exit_output(status), original)
        shell = time.monotonic() - start
        require(
            marker.read_text() == "released",
            "Shell returned before the disposal hold ended",
        )
        require(
            not pane.notice_visible(), "Exit notice remained after the shell returned"
        )
        record(
            "held_exit_feedback",
            attempt=attempt,
            columns=columns,
            rows=rows,
            first_visible_ms=round(first * 1000, 1),
            held_visible_ms=round(held * 1000, 1),
            shell_return_ms=round(shell * 1000, 1),
        )
    narrow_pane(pane, initial_width)
    pane.exit(pane.launch(command, ORIGINAL))


def review_custom(
    pane: Pane,
    fixture: Fixture,
    observations: Callable[[], tuple[dict[str, bool], ...]],
    record: Callable[..., None],
) -> None:
    """Review the session commands and credential scope in an explicit session directory."""
    original = fixture.seed()
    status = pane.launch("resume " + shlex.quote(str(original)), ORIGINAL)
    command = resume_command(pane.exit(status), original)
    status = pane.launch(command, ORIGINAL)
    record("idle_exit_and_resume", journal_id="herdr-review-original")

    pane.submit("/fork")
    pane.wait("Session forked to")
    forks = [
        (sid, path, rows)
        for sid, (path, rows) in fixture.sessions().items()
        if rows[0].get("parentSession") == "herdr-review-original"
    ]
    require(len(forks) == 1, "Expected one parent-linked fork")
    sid, path, rows = forks[0]
    require(messages(rows, "user") == [ORIGINAL], "Fork transcript changed")
    require(
        (path.with_suffix("") / "fork-proof.txt").read_text()
        == "Synthetic fork artifact\n",
        "Fork artifact differs",
    )
    record("fork_on_enter", journal_id=sid)

    pane.submit("/resume")
    pane.wait("Resume a previous session")
    pane.type(original.name)
    pane.key("enter")
    pane.wait("Resumed session herdr-review-original")
    record("resume_on_picker_enter")

    expected = ["litellm", "openai-codex"]
    require(fixture.credential_providers() == expected, "Unexpected initial providers")
    pane.submit("/model remove openai")
    pane.wait("Remove connection")
    pane.key("esc")
    pane.wait_ready()
    require(fixture.credential_providers() == expected, "Escape changed credentials")
    pane.submit("/model remove openai --confirm")
    pane.wait("Removed the saved ChatGPT")
    require(
        fixture.credential_providers() == ["litellm"],
        "Removal changed the wrong credential scope",
    )
    record("model_remove_cancel_and_confirm", remaining_providers=["litellm"])

    before = set(fixture.sessions())
    pane.submit("/new")
    pane.wait("New session")
    created = [
        (sid, path, rows)
        for sid, (path, rows) in fixture.sessions().items()
        if sid not in before
    ]
    require(
        len(created) == 1 and not messages(created[0][2], "user"),
        "Expected one fresh saved session",
    )
    sid, journal, _ = created[0]
    record("new_on_enter", journal_id=sid)

    pane.submit(FIRST)
    wait_for(
        lambda: any(row["held"] for row in observations()),
        28,
        "The provider did not start the first response",
    )
    pane.submit(QUEUED)
    pane.wait("Steer: " + QUEUED)
    command = resume_command(pane.exit(status), journal)
    _, rows = fixture.sessions()[sid]
    require(
        messages(rows, "user") == [FIRST],
        "Only the first user prompt should have been saved",
    )
    require(
        not any(messages(rows, "assistant")),
        "The interrupted provider should have produced no reply text",
    )
    require(
        not any(row["queued"] for row in observations()),
        "Queued prompt reached the provider",
    )
    status = pane.launch(command, FIRST)
    record("active_exit_and_exact_resume", journal_id=sid, queued_prompt_sent=False)

    review_attachment(pane, status, fixture.root, journal, record)


def review_attachment(
    pane: Pane,
    status: str,
    root: Path,
    journal: Path,
    record: Callable[..., None],
) -> None:
    """Round-trip a PNG draft through exit, the journal, and interactive resume."""
    image = root / "fixture.png"
    image.write_bytes(PNG)
    pane.submit("/attach " + shlex.quote(str(image)))
    pane.wait("Image1")
    command = resume_command(pane.exit(status), journal)
    snapshot = json.loads((journal.with_suffix("") / "draft.json").read_text())
    require(
        "/exit" not in snapshot["editor"]["text"] and len(snapshot["attachments"]) == 1,
        "Unexpected saved draft",
    )
    source = snapshot["sources"][snapshot["attachments"][0]["source"]]
    require(
        source["mimeType"] == "image/png" and base64.b64decode(source["data"]) == PNG,
        "Saved PNG bytes differ",
    )
    status = pane.launch(command, FIRST)
    pane.wait("Image1")
    record("attachment_round_trip", sha256=hashlib.sha256(PNG).hexdigest())
    pane.exit(status)


def review_default(
    pane: Pane,
    fixture: Fixture,
    observations: Callable[[], tuple[dict[str, bool], ...]],
    record: Callable[..., None],
) -> None:
    """Verify default exit summaries and exact resume behavior in Herdr."""
    summary = pane.exit(pane.launch())
    require(
        len(summary) == 1 and summary[0].startswith("Session ID: "),
        f"Unexpected empty summary {summary!r}",
    )
    record("codex_baseline_empty_summary")

    status = pane.launch()
    pane.submit(COMPLETED)
    pane.wait(REPLY)
    time.sleep(0.8)
    summary = pane.exit(status)
    sessions = fixture.sessions()
    ids = [
        sid
        for sid, (_, rows) in sessions.items()
        if messages(rows, "user") == [COMPLETED]
    ]
    require(
        len(ids) == 1 and messages(sessions[ids[0]][1], "assistant") == [REPLY],
        "Completed transcript differs",
    )
    sid = ids[0]
    command = resume_command(summary, sid)
    require(
        summary
        == [
            CONTINUE,
            f"  xcsh resume {sid}",
            f"Or run xcsh resume --all and select {COMPLETED}.",
        ],
        f"Completed summary differs {summary!r}",
    )
    status = pane.launch(command, REPLY)
    record(
        "completed_summary_without_token_usage_and_resume",
        journal_id=sid,
    )
    pane.exit(status)

    status = pane.launch()
    pane.submit(FIRST)
    wait_for(
        lambda: any(row["held"] for row in observations()),
        28,
        "The provider did not start the interrupted case",
    )
    summary = pane.exit(status)
    ids = [
        sid
        for sid, (_, rows) in fixture.sessions().items()
        if messages(rows, "user") == [FIRST]
    ]
    require(len(ids) == 1, "Interrupted journal was not saved exactly once")
    sid = ids[0]
    command = resume_command(summary, sid)
    require(
        summary
        == [
            CONTINUE,
            f"  xcsh resume {sid}",
            f"Or run xcsh resume --all and select {FIRST}.",
        ],
        f"Interrupted summary differs {summary!r}",
    )
    status = pane.launch(command, FIRST)
    record("codex_baseline_interrupted_summary_and_resume", journal_id=sid)
    pane.exit(status)


def main() -> None:
    """Run the interactive review and emit its outcome."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--store",
        type=Path,
        required=True,
        help="Isolated store holding the verified prototype",
    )
    parser.add_argument(
        "--expect-head",
        required=True,
        help="Full Git SHA to verify against the running prototype",
    )
    parser.add_argument(
        "--launcher", type=Path, help="Verified launcher when outside the store"
    )
    parser.add_argument("--receipt", type=Path, help="Write a sanitized JSON receipt")
    parser.add_argument(
        "--feedback-only",
        action="store_true",
        help="Run only the held exit timing and resume cases",
    )
    args = parser.parse_args()
    require(
        os.environ.get("HERDR_ENV") == "1",
        "Run this review from a pane in the intended Herdr session",
    )
    server = json.loads(herdr("status", "server", "--json"))
    require(
        server["running"] and server["compatible"],
        "The inherited Herdr server is unavailable",
    )
    launcher, identity = verify_prototype(
        args.store.resolve(strict=True), args.expect_head, args.launcher
    )
    receipt = {
        "schema": 1,
        "purpose": "Interactive xcsh exit and resume review",
        "owner": "xcsh-exit task",
        "release_condition": "Remove after release acceptance for this candidate",
        "prototype": identity,
        "exit_summary_reference": {
            "cli": "Codex CLI v0.180.0",
            "mode": "local-session",
            "source": "Observed Herdr baseline in PR #6738",
            "xcsh_difference": "Exit summaries omit token usage",
        },
        "herdr_version": server["version"],
        "runner_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "cases": [],
        "passed": False,
    }

    def record(name: str, **details: object) -> None:
        receipt["cases"].append({"name": name, "passed": True, **details})
        print(f"PASS {name}", flush=True)

    try:
        with (
            tempfile.TemporaryDirectory(
                prefix="x6735-review-", dir="/tmp"
            ) as temporary,
            review_pane() as pane,
        ):
            root = Path(temporary).resolve()
            receipt["pane"] = pane.id
            if not args.feedback_only:
                for name, test in (
                    ("custom", review_custom),
                    ("default", review_default),
                ):
                    with provider() as (endpoint, observations):
                        fixture = Fixture(
                            root / name, launcher, endpoint, custom=name == "custom"
                        )
                        fixture.start_shell(pane)
                        test(pane, fixture, observations, record)
                        fixture.end_shell(pane)
            with provider() as (endpoint, _):
                fixture = Fixture(
                    root / "feedback",
                    launcher,
                    endpoint,
                    custom=True,
                    hold_disposal=True,
                )
                fixture.start_shell(pane)
                review_feedback(pane, fixture, record)
                fixture.end_shell(pane)
        receipt["passed"] = True
        print(f"{len(receipt['cases'])} Herdr cases passed on {identity['build_id']}")
    finally:
        if args.receipt:
            args.receipt.write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    try:
        main()
    except (AssertionError, RuntimeError, OSError, subprocess.TimeoutExpired) as error:
        sys.exit(f"Herdr exit review failed: {error}")
