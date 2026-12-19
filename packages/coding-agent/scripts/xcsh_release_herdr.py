# The caller selects the verified installed executable and manages the release gates.
# ruff: noqa: D102, EM101, N802, PLR2004, S101, S603, S607, T201, TRY003
"""Drive installed xcsh keyboard turns against a fixture or qualified LiteLLM route."""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass
from hashlib import file_digest
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

from ai_assistant_herdr import (
    FixtureHandler,
    FixtureServer,
    capture,
    herdr,
    pane_geometry,
    screen,
    visible_text,
    wait_for,
)

READY = "HERDR_READY"
INVENTORY = (
    "Synthetic inventory\nÉtagère: 14\nOranges: 26\n茶: 19\n"
    "Which item has the largest value, and by how much does it exceed the next largest? "
    "Answer using the item, value, and difference."
)
INVENTORY_RESULT = "Oranges 26, difference 7"
FIXTURE_MODEL = "openai/gpt-5"
MEDIA_MODEL = "openai/gpt-6.3-astra"
LIVE_MODEL = "litellm/gpt-6.2-sol"
LIVE_ROUTE_KEYS = ("LITELLM_BASE_URL", "LITELLM_API_KEY")


def server_event(event_type: str, **data: object) -> bytes:
    """Encode a Responses streaming event."""
    return f"data: {json.dumps({'type': event_type, **data})}\n\n".encode()


class ResponsesHandler(FixtureHandler):
    """Provide only synthetic text or a deliberately delayed stream."""

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        if self.path != "/v1/responses":
            self.reply(404, b"{}")
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with self.server.lock:
            self.server.posts.append((self.path, request))
            index = len(self.server.posts)
        text = request_text(request)
        answer = READY if text.endswith(f"{READY}.") else INVENTORY_RESULT
        if text == "Wait for cancellation.":
            answer = "Partial fixture response"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        with contextlib.suppress(OSError):
            self.wfile.write(
                server_event(
                    "response.output_item.added",
                    output_index=0,
                    item={
                        "type": "message",
                        "id": f"msg_{index}",
                        "role": "assistant",
                        "content": [],
                    },
                )
                + server_event(
                    "response.content_part.added",
                    output_index=0,
                    content_index=0,
                    part={"type": "output_text", "text": ""},
                )
                + server_event(
                    "response.output_text.delta",
                    output_index=0,
                    content_index=0,
                    delta=answer,
                )
            )
            self.wfile.flush()
            if text == "Wait for cancellation.":
                self.server.release.wait(12)
            self.wfile.write(
                server_event(
                    "response.completed",
                    response={
                        "id": f"resp_{index}",
                        "status": "completed",
                        "output": [],
                    },
                )
            )


def request_text(request: dict) -> str:
    """Return the latest user text from a captured Responses request."""
    return [
        part["text"]
        for item in request["input"]
        if item.get("role") == "user"
        for part in item["content"]
        if part.get("type") == "input_text"
    ][-1]


def journal(root: Path) -> list[dict]:
    """Read message entries while the app is still running."""
    messages = []
    for path in (root / "sessions").glob("*.jsonl"):
        for line in path.read_text(encoding="utf-8").splitlines():
            with contextlib.suppress(json.JSONDecodeError):
                entry = json.loads(line)
                if entry["type"] == "message":
                    messages.append(entry["message"])
    return messages


def message_text(message: dict) -> str:
    """Return only the rendered text blocks from a journal message."""
    content = message.get("content", "")
    if isinstance(content, str):
        return content
    return "".join(
        block.get("text", "") for block in content if block.get("type") == "text"
    )


def secret_writer(fifo: Path, route: dict[str, str]) -> None:
    """Pass inherited gateway settings once through a private pipe."""
    now = time.monotonic()
    while time.monotonic() - now < 15:
        try:
            fd = os.open(fifo, os.O_WRONLY | os.O_NONBLOCK)
        except OSError:
            time.sleep(0.05)
            continue
        with (
            contextlib.suppress(BrokenPipeError),
            os.fdopen(fd, "w", encoding="utf-8") as pipe,
        ):
            for name, value in route.items():
                pipe.write(f"export {name}={shlex.quote(value)}\n")
        return


def seed_gateway_profile(
    agent_dir: Path, model: str, transport: str = "openai-responses"
) -> None:
    """Copy only the configured routes and saved qualification for this model."""
    source = Path.home() / ".xcsh/agent"
    providers = json.loads(
        subprocess.check_output(
            [
                "yq",
                "-o=json",
                '.providers | {"litellm": .litellm, "anthropic": .anthropic}',
                str(source / "models.yml"),
            ],
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
    )
    config = {
        name: {
            **{
                field: provider[field]
                for field in ("api", "baseUrl", "discovery")
                if field in provider
            },
            "apiKey": "LITELLM_API_KEY",
        }
        for name, provider in providers.items()
        if provider
    }
    (agent_dir / "models.yml").write_text(
        json.dumps({"providers": config}), encoding="utf-8"
    )
    receipts = source / "litellm-audit"
    for candidate in receipts.glob("*/*.json"):
        receipt = json.loads(candidate.read_text(encoding="utf-8"))
        if (
            receipt.get("id") == model.split("/", 1)[1]
            and receipt.get("status") == "agent"
            and receipt.get("transport") == transport
        ):
            dest = agent_dir / "litellm-audit" / candidate.relative_to(receipts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(candidate, dest)


@dataclass(frozen=True)
class LaunchOptions:
    """Select a fixture or gateway route and the session flags."""

    offline: bool = False
    session_flags: tuple[str, ...] = ("--no-tools",)
    transport: str = "openai-responses"
    config_home: Path | None = None


def launch(
    pane: str,
    executable: Path,
    root: Path,
    model: str,
    fixture: FixtureServer | None,
    *,
    options: LaunchOptions = LaunchOptions(),
) -> None:
    """Use a clean profile and a deliberate model route."""
    agent_dir = root / "agent"
    agent_dir.mkdir()
    (root / "sessions").mkdir()
    cmd = [
        "env",
        "-i",
        f"HOME={root}",
        f"PATH={os.environ['PATH']}",
        f"XDG_CONFIG_HOME={options.config_home or root / 'config'}",
        f"XDG_CACHE_HOME={root / 'cache'}",
        f"XDG_DATA_HOME={root / 'data'}",
        f"XDG_STATE_HOME={root / 'state'}",
        f"PI_CODING_AGENT_DIR={agent_dir}",
        "TERM=xterm-256color",
    ]
    if options.offline:
        # The model keeps its production capability identity. The local proxy
        # rejects CONNECT and cannot access any upstream service.
        if fixture is None:
            raise AssertionError("offline model requires the loopback proxy")
        cmd.extend(
            (
                f"https_proxy=http://127.0.0.1:{fixture.server_port}",
                "OPENAI_API_KEY=synthetic",
            )
        )
        models = {
            "providers": {
                "openai": {
                    "baseUrl": "https://api.openai.com/v1",
                    "api": "openai-responses",
                    "apiKey": "synthetic",
                    "models": [{"id": MEDIA_MODEL.split("/", 1)[1], "input": ["text"]}],
                }
            }
        }
        (agent_dir / "models.yml").write_text(json.dumps(models), encoding="utf-8")
    elif fixture:
        cmd.extend((f"NODE_EXTRA_CA_CERTS={fixture.trust}", "OPENAI_API_KEY=synthetic"))
        (agent_dir / "models.yml").write_text(
            json.dumps(
                {
                    "providers": {
                        "openai": {
                            "baseUrl": fixture.url + "/v1",
                            "apiKey": "synthetic",
                        }
                    }
                }
            ),
            encoding="utf-8",
        )
    args = [
        str(executable),
        "--model",
        model,
        f"--cd={root}",
        f"--session-dir={root / 'sessions'}",
        "--no-extensions",
        "--no-lsp",
        "--no-mcp",
        "--no-skills",
        "--no-rules",
        "--no-memories",
        "--no-title",
    ]
    args.extend(options.session_flags)
    script = root / "launch.sh"
    if fixture or options.offline:
        entry = shlex.join([*cmd, *args])
    else:
        seed_gateway_profile(agent_dir, model, options.transport)
        fifo = root / "settings.fifo"
        os.mkfifo(fifo, 0o600)
        route = {key: os.environ[key] for key in LIVE_ROUTE_KEYS}
        route.update(
            {
                key: value
                for key, value in os.environ.items()
                if key.startswith("LITELLM_")
            }
        )
        worker = threading.Thread(target=secret_writer, args=(fifo, route), daemon=True)
        worker.start()
        entry = shlex.join(
            [
                *cmd,
                "/bin/sh",
                "-c",
                (
                    f"settings=$(/bin/cat {shlex.quote(str(fifo))}) && "
                    f'eval "$settings" && unset settings && exec {shlex.join(args)}'
                ),
            ]
        )
    script.write_text(
        f"cd {shlex.quote(str(root))} || exit\nexec {entry}\n", encoding="utf-8"
    )
    herdr("pane", "run", pane, f"/bin/sh {shlex.quote(str(script))}")


def settle(root: Path, count: int) -> list[dict] | None:
    """Wait on the application journal to distinguish submission from terminal echo."""
    messages = journal(root)
    if len([item for item in messages if item["role"] == "assistant"]) >= count:
        return messages
    return None


def verify_turn(root: Path, pane: str, count: int, expected: str, model: str) -> dict:
    """Verify exact journal text and one response per submission."""
    result = wait_for(lambda: settle(root, count), 55, "assistant turn did not settle")
    users = [message for message in result if message["role"] == "user"]
    answers = [message for message in result if message["role"] == "assistant"]
    assert len(users) == len(answers) == count, "unexpected submission or answer count"
    assert message_text(users[-1]) == expected, (
        "submitted text differs from edited draft"
    )
    answer = answers[-1]
    assert answer.get("model") == model.split("/", 1)[1], (
        "journal model did not match requested model"
    )
    assert answer.get("provider") == model.split("/", 1)[0], (
        "unexpected journal provider"
    )
    assert answer.get("api") == "openai-responses", "unexpected provider transport"
    outcome = answer.get("stopReason", "")
    if outcome == "error":
        error = answer.get("errorMessage", "")
        status = re.search(r"(?<!\d)(401|403|429)(?!\d)", error)
        raise AssertionError(
            "provider turn failed" + (f" (HTTP {status[1]})" if status else "")
        )
    text = message_text(answer)
    if text:
        wait_for(
            lambda: (
                visible_text(text.replace("*", "").replace("`", ""))
                in visible_text(screen(pane))
            ),
            8,
            "answer absent from rendered pane",
        )
    return {
        "answer": text,
        "outcome": outcome,
        "provider": answer.get("provider"),
        "api": answer.get("api"),
    }


def send(pane: str, text: str) -> None:
    """Paste text and submit with a logical Enter event."""
    herdr("pane", "send-text", pane, text)
    herdr("pane", "send-keys", pane, "enter")


def media_assets(root: Path) -> list[Path]:
    """Generate offline voice and color fixtures with spaces in their paths."""
    audio = [root / "amber door.wav", root / "green hall.mp3"]
    for file, phrase in zip(audio, ("amber door", "green hall"), strict=True):
        intermediate = file.with_suffix(".aiff")
        subprocess.run(
            ["/usr/bin/say", "-o", str(intermediate), phrase], check=True, timeout=20
        )
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(intermediate), str(file)],
            check=True,
            timeout=20,
        )
        intermediate.unlink()
    video = root / "red green blue.mp4"
    command = ["ffmpeg", "-y", "-loglevel", "error"]
    for color in ("red", "green", "blue"):
        command.extend(("-f", "lavfi", "-i", f"color=c={color}:s=96x96:d=0.5"))
    command.extend(
        (
            "-filter_complex",
            "[0:v][1:v][2:v]concat=n=3:v=1:a=0",
            "-pix_fmt",
            "yuv420p",
            str(video),
        )
    )
    subprocess.run(command, check=True, timeout=20)
    return [*audio, video]


def media_draft(
    root: Path,
    pane: str,
    fixture: FixtureServer,
    record: Callable[[dict], None],
    *,
    explicit_brackets: bool,
) -> list[dict]:
    """Verify local attachment handling without issuing inference requests."""
    model_id = MEDIA_MODEL.split("/", 1)[1]
    wait_for(
        lambda: model_id in screen(pane).casefold() and "idle" in screen(pane),
        22,
        "media model absent from TUI",
    )
    files = media_assets(root)

    def paste(paths: list[Path]) -> None:
        text = " ".join(f'"{path}"' for path in paths)
        if explicit_brackets:
            text = f"\x1b[200~{text}\x1b[201~"
        herdr("pane", "send-text", pane, text)

    def visible(required: str, case: str) -> None:
        wait_for(lambda: required in visible_text(screen(pane)), 6, case)
        capture(record, pane, case, "settled")

    capture(record, pane, "media", "composer")
    paste(files)
    visible("Video #3:", "media-labels")
    assert all(file.name in visible_text(screen(pane)) for file in files), (
        "attachment label missing"
    )
    herdr("pane", "send-keys", pane, "ctrl+c")
    wait_for(
        lambda: "[Audio #1" not in screen(pane),
        6,
        "cleared attachment label was retained",
    )
    capture(record, pane, "media-removal", "settled")
    paste(files * 2)
    visible("Attach up to four media files per message.", "media-count-limit")

    for case, size, error in (
        ("empty", 0, "has an unsupported file size"),
        ("oversized", 12 * 1024 * 1024 + 1, "has an unsupported file size"),
        ("missing", 1, "is unavailable"),
    ):
        file = root / f"{case} attachment.wav"
        with file.open("wb") as out:
            out.truncate(size)
        herdr("pane", "send-text", pane, "Describe the fixture. ")
        paste([file])
        wait_for(
            lambda name=file.name: name in visible_text(screen(pane)),
            6,
            "attachment did not appear",
        )
        capture(record, pane, f"media-{case}", "draft", input=["paste quoted path"])
        if case == "missing":
            file.unlink()
        herdr("pane", "send-keys", pane, "enter")
        visible(f"{file.name}] {error}", f"media-{case}")
        assert "Describe the fixture." in visible_text(screen(pane)), (
            "draft did not recover after rejection"
        )
        assert file.name in visible_text(screen(pane)), (
            "attachment draft did not recover after rejection"
        )
        herdr("pane", "send-keys", pane, "ctrl+u", "ctrl+k")

    assert not journal(root), "local validation appended an inference turn"
    assert not fixture.posts, "local validation submitted an inference request"
    return [{"outcome": "validated", "assets": [file.name for file in files]}]


def keyboard(
    root: Path,
    pane: str,
    model: str,
    fixture: FixtureServer | None,
    record: Callable[[dict], None],
) -> list[dict]:
    """Edit, submit, recall, navigate, and verify the logical turns."""
    model_name = model.split("/", 1)[1].casefold()

    def model_ready() -> bool:
        visible = screen(pane).casefold()
        return "idle" in visible and any(
            line.strip().startswith(model_name) for line in visible.splitlines()
        )

    wait_for(model_ready, 22, "requested model absent from the TUI")
    capture(record, pane, "marker", "composer")
    draft = f"Reply with exactly {READY}X."
    expected = f"Reply with exactly {READY}."
    herdr("pane", "send-text", pane, draft)
    herdr("pane", "send-keys", pane, "left", "backspace")
    wait_for(
        lambda: expected in visible_text(screen(pane)),
        4,
        "keyboard correction not rendered",
    )
    if fixture:
        herdr("pane", "send-keys", pane, "ctrl+minus")
        wait_for(
            lambda: draft in visible_text(screen(pane)), 4, "undo did not restore text"
        )
        herdr("pane", "send-keys", pane, "backspace")
        wait_for(
            lambda: expected in visible_text(screen(pane)),
            4,
            "editing after undo failed",
        )
    herdr("pane", "send-keys", pane, "right")
    capture(
        record, pane, "marker", "draft", input=["paste", "left", "backspace", "right"]
    )
    t = time.monotonic()
    herdr("pane", "send-keys", pane, "enter")
    capture(record, pane, "marker", "submitted", input=["enter"])
    marker = verify_turn(root, pane, 1, expected, model)
    assert marker["answer"].strip() == READY, "marker answer mismatch"
    marker["seconds"] = round(time.monotonic() - t, 2)
    capture(record, pane, "marker", "settled", journal=marker)

    herdr("pane", "send-keys", pane, "up")
    wait_for(
        lambda: screen(pane).count(expected) >= 2,
        5,
        "history recall absent from composer",
    )
    capture(record, pane, "inventory", "history", input=["up"])
    herdr("pane", "send-keys", pane, "down", "pageup", "pagedown")
    herdr("pane", "send-text", pane, INVENTORY)
    wait_for(
        lambda: all(name in screen(pane) for name in ("Étagère", "Oranges", "茶")),
        5,
        "Unicode draft absent",
    )
    capture(
        record,
        pane,
        "inventory",
        "draft",
        input=["down", "pageup", "pagedown", "multiline paste"],
    )
    t = time.monotonic()
    herdr("pane", "send-keys", pane, "enter")
    capture(record, pane, "inventory", "submitted", input=["enter"])
    inventory = verify_turn(root, pane, 2, INVENTORY, model)
    assert all(
        re.search(pattern, inventory["answer"])
        for pattern in (r"(?i)\boranges\b", r"\b26\b", r"\b7\b")
    ), "inventory answer mismatch"
    inventory["seconds"] = round(time.monotonic() - t, 2)
    capture(record, pane, "inventory", "settled", journal=inventory)

    if fixture:
        send(pane, "Wait for cancellation.")
        wait_for(
            lambda: "Partial fixture response" in screen(pane),
            8,
            "partial response not visible",
        )
        capture(record, pane, "cancellation", "in-flight", input=["esc"])
        herdr("pane", "send-keys", pane, "esc")
        try:
            wait_for(lambda: settle(root, 3), 1.5, "Escape left the stream active")
        except AssertionError:
            capture(
                record, pane, "cancellation", "escape-did-not-abort", input=["ctrl+c"]
            )
            herdr("pane", "send-keys", pane, "ctrl+c")
        aborted = verify_turn(root, pane, 3, "Wait for cancellation.", model)
        fixture.release.set()
        assert aborted["outcome"] == "aborted", "delayed stream did not abort"
        send(pane, expected)
        recovered = verify_turn(root, pane, 4, expected, model)
        assert recovered["answer"].strip() == READY, "next turn did not recover"
        expected_requests = [expected, INVENTORY, "Wait for cancellation.", expected]
        assert [request_text(body) for _, body in fixture.posts] == expected_requests, (
            "fixture submit sequence differs"
        )
        capture(record, pane, "recovery", "settled", journal=recovered, posts=4)
        return [marker, inventory, aborted, recovered]
    return [marker, inventory]


def main() -> int:
    """Run one explicit lane and close its own pane and temporary state."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument("--direction", choices=("right", "down"), default="right")
    parser.add_argument("--evidence", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--live", action="store_true")
    mode.add_argument("--media", action="store_true")
    parser.add_argument(
        "--explicit-brackets",
        action="store_true",
        help="Supply the bracket markers when the Herdr server sends literal pane text.",
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from an authorized Herdr pane.")
    if args.live and not all(os.environ.get(key) for key in LIVE_ROUTE_KEYS):
        parser.error("The configured LiteLLM gateway environment is unavailable.")
    fd = os.open(args.evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    model = LIVE_MODEL if args.live else MEDIA_MODEL if args.media else FIXTURE_MODEL
    executable = args.executable.absolute()
    with (
        os.fdopen(fd, "w", encoding="utf-8") as trace,
        tempfile.TemporaryDirectory(prefix="xcsh-release-herdr-") as temp,
    ):

        def record(event: dict) -> None:
            if args.live:
                # Live errors can render gateway addresses. Preserve the
                # synthetic input events and checked journal outcome only.
                for field in ("visible", "unwrapped", "ansi"):
                    event.pop(field, None)
            trace.write(json.dumps(event, ensure_ascii=False) + "\n")
            trace.flush()

        root = Path(temp)
        ready = "xcsh fixture shell ready"
        (root / ".zshrc").write_text(
            f"print -r -- {shlex.quote(ready)}\n", encoding="utf-8"
        )
        pane = json.loads(
            herdr(
                "pane",
                "split",
                "--current",
                "--direction",
                args.direction,
                "--no-focus",
                "--cwd",
                temp,
                "--env",
                f"ZDOTDIR={temp}",
            )
        )["result"]["pane"]["pane_id"]
        try:
            with executable.open("rb") as binary:
                digest = file_digest(binary, "sha256").hexdigest()
            geometry = pane_geometry(pane)
            record({"stage": "artifact", "sha256": digest, "model": model, **geometry})
            with contextlib.ExitStack() as stack:
                fixture = None
                if not args.live:
                    fixture = stack.enter_context(
                        FixtureServer(root, handler=ResponsesHandler)
                    )
                    fixture.release = threading.Event()
                    worker = threading.Thread(target=fixture.serve_forever, daemon=True)
                    worker.start()
                    stack.callback(worker.join, 5)
                    stack.callback(fixture.shutdown)
                    stack.callback(fixture.release.set)
                wait_for(
                    lambda: ready in screen(pane), 10, "isolated shell did not start"
                )
                launch(
                    pane,
                    executable,
                    root,
                    model,
                    fixture,
                    options=LaunchOptions(offline=args.media),
                )
                if args.media and fixture:
                    results = media_draft(
                        root,
                        pane,
                        fixture,
                        record,
                        explicit_brackets=args.explicit_brackets,
                    )
                else:
                    results = keyboard(root, pane, model, fixture, record)
                print(
                    json.dumps(
                        {"model": model, **geometry, "results": results},
                        ensure_ascii=False,
                    )
                )
        except AssertionError as error:
            capture(record, pane, "keyboard", "failure", error=str(error))
            print(f"FAIL {error}")
            return 1
        finally:
            herdr("pane", "close", pane)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
