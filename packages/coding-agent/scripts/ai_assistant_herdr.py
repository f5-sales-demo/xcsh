# CLI diagnostics and subprocesses are intentional. The caller selects the installed binary.
# ruff: noqa: D101, D102, D103, D107, EM101, EM102, S603, S607, T201, TRY003
"""Run the Assistant prompt matrix against an installed xcsh via its Herdr TUI."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shlex
import ssl
import subprocess
import tempfile
import threading
import time
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

MATRIX = Path(__file__).resolve().parents[1] / "test/fixtures/ai-assistant-prompts.json"
ANSWER_TYPE = "f5-xc-ai-assistant"
ANSWERS = {
    "guidance": ("generic_response", "Inspect the request log."),
    "event": ("explain_log", "The fixture event was blocked."),
    "follow-up": ("explain_log", "The recorded action was block."),
    "filter": ("gen_dashboard_filter", "Filtered blocked POST requests."),
    "posture": ("site_analysis_response", "The fixture site is healthy."),
}


def response_for(fixture: str) -> tuple[int, bytes]:
    if fixture in ANSWERS:
        form, summary = ANSWERS[fixture]
        return 200, json.dumps(
            {"query_id": f"fixture-{fixture}", form: {"summary": summary}}
        ).encode()
    if fixture == "unsafe":
        return 200, json.dumps(
            {
                "generic_response": {
                    "summary": "<p>One readable answer.</p><script>alert(1)</script>",
                    "text": "One readable answer.",
                    "explanation": "\x1b[0;31mBearer fixture-credential",
                    "links": [
                        {"url": "javascript:alert(1)"},
                        {"url": "//protocol-relative.test"},
                    ],
                }
            }
        ).encode()
    errors = {
        "permission": (403, b"{}"),
        "throttle": (429, b"{}"),
        "malformed": (200, b"{incomplete"),
        "oversized": (200, b" " * (256 * 1024 + 1)),
        "unknown": (200, b'{"unknown":{"summary":"unexpected raw data"}}'),
        "unmatched": (
            200,
            b'{"generic_response":{"summary":"No matching security event.","is_error":true}}',
        ),
    }
    return errors.get(fixture, (500, b"{}"))


class FixtureServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, root: Path) -> None:
        self.fixture = ""
        self.posts: list[tuple[str, dict[str, str]]] = []
        self.lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), FixtureHandler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.trust = root / "fixture.crt"
        key = root / "fixture.key"
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=127.0.0.1",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-out",
                str(self.trust),
                "-keyout",
                str(key),
            ],
            check=True,
            capture_output=True,
            timeout=10,
        )
        context.load_cert_chain(self.trust, key)
        self.socket = context.wrap_socket(self.socket, server_side=True)
        self.url = f"https://127.0.0.1:{self.server_port}"


class FixtureHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args: object) -> None:
        pass

    def reply(self, status: int, payload: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        # Cancellation and oversized response handling can close the connection.
        with suppress(OSError):
            self.wfile.write(payload)

    def do_GET(self) -> None:
        names = [
            {"name": name, "metadata": {"name": name}}
            for name in ("example-lab", "example-other-lab")
        ]
        self.reply(200, json.dumps({"items": names}).encode())

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        if length < 1 or length > 64 * 1024:
            self.reply(400, b"{}")
            return
        body = json.loads(self.rfile.read(length))
        with self.server.lock:
            self.server.posts.append((self.path, body))
            fixture = self.server.fixture
        if fixture == "transport":
            self.close_connection = True
            return
        if fixture in {"delayed", "timeout"}:
            time.sleep(35 if fixture == "timeout" else 4)
            fixture = "guidance"
        self.reply(*response_for(fixture))


def herdr(*args: str) -> str:
    result = subprocess.run(
        ["herdr", *args], capture_output=True, text=True, timeout=10, check=False
    )
    if result.returncode:
        try:
            cause = json.loads(result.stderr).get("error", {}).get("code", "unknown")
        except json.JSONDecodeError:
            cause = "unknown"
        raise AssertionError(
            f"Herdr {args[0]} {args[1]} returned {result.returncode} ({cause})"
        )
    return result.stdout


def screen(pane: str) -> str:
    return herdr("pane", "read", pane, "--source", "visible", "--lines", "60")


def transcript(root: Path) -> list[dict]:
    entries = []
    for journal in root.rglob("*.jsonl"):
        for line in journal.read_text(encoding="utf-8").splitlines():
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if (
                entry.get("type") == "custom_message"
                and entry.get("customType") == ANSWER_TYPE
            ):
                entries.append(entry)
    return entries


def wait_for(
    predicate: Callable[[], bool | str | None], seconds: float, label: str
) -> str | bool:
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        result = predicate()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(label)


def visible_text(text: str) -> str:
    return " ".join(text.split())


def run_case(
    pane: str, executable: Path, root: Path, fixture: FixtureServer, case: dict
) -> None:
    case_root = root / case["name"]
    config = case_root / "config"
    contexts = config / "xcsh/contexts"
    contexts.mkdir(parents=True, mode=0o700)
    sessions = case_root / "sessions"
    sessions.mkdir()
    profile = {
        "name": "assistant-fixture",
        "apiUrl": fixture.url,
        "apiToken": "fixture-only",
        "defaultNamespace": case["context"]["namespace"],
    }
    (contexts / "assistant-fixture.json").write_text(
        json.dumps(profile), encoding="utf-8"
    )
    env = {
        "HOME": str(case_root),
        "PATH": os.environ["PATH"],
        "XDG_CONFIG_HOME": str(config),
        "XDG_CACHE_HOME": str(case_root / "cache"),
        "XDG_DATA_HOME": str(case_root / "data"),
        "XDG_STATE_HOME": str(case_root / "state"),
        "PI_CODING_AGENT_DIR": str(case_root / "agent"),
        "NODE_EXTRA_CA_CERTS": str(fixture.trust),
    }
    command = [
        "env",
        "-i",
        *(f"{k}={v}" for k, v in env.items()),
        "TERM=xterm-256color",
        str(executable),
        "--context=assistant-fixture",
        f"--session-dir={sessions}",
        "--no-extensions",
        "--no-skills",
        "--no-rules",
        "--no-memories",
    ]
    launch = case_root / "launch.sh"
    launch.write_text(
        f"cd {shlex.quote(str(case_root))} || exit 1\nexec {shlex.join(command)}\n",
        encoding="utf-8",
    )
    herdr("pane", "run", pane, f"/bin/sh {shlex.quote(str(launch))}")
    wait_for(
        lambda: any(
            marker in screen(pane)
            for marker in ("Choose a model", "Connect a model provider", "idle")
        ),
        20,
        "no-model startup did not reach the editor",
    )
    previous_answers = 0
    for step in case["steps"]:
        with fixture.lock:
            first_post = len(fixture.posts)
            fixture.fixture = step.get("fixture", "")
        herdr("pane", "run", pane, step["prompt"])
        if control := step.get("afterPost"):
            wait_for(
                lambda first_post=first_post: len(fixture.posts) > first_post,
                8,
                "fixture did not receive the pending POST",
            )
            if key := control.get("key"):
                herdr("pane", "send-keys", pane, key)
            else:
                herdr("pane", "run", pane, control["prompt"])
        is_answer = step["route"] in {"ask", "clarify"}
        required = step["required"]

        def check(
            required: str = required,
            is_answer: bool = is_answer,
            previous_answers: int = previous_answers,
        ) -> str | None:
            text = screen(pane)
            if required not in visible_text(text):
                return None
            if is_answer and len(transcript(sessions)) <= previous_answers:
                return None
            return text

        displayed = wait_for(
            check,
            42 if step.get("fixture") == "timeout" else 15,
            f"missing {step['route']} outcome: {required}",
        )
        entries = transcript(sessions)
        if len(entries) != previous_answers + int(is_answer):
            raise AssertionError("unexpected logical answer count")
        if is_answer:
            answer = entries[-1]["content"]
            if required not in answer or any(
                item in answer for item in step["forbidden"]
            ):
                raise AssertionError(
                    "journal content did not match the expected outcome"
                )
        previous_answers = len(entries)
        with fixture.lock:
            posts = fixture.posts[first_post:]
        expected = step.get("request")
        expected_posts = (
            []
            if not expected
            else [(f"/api/gen-ai/namespaces/{expected['namespace']}/query", expected)]
        )
        if len(posts) != step["postCount"] or posts != expected_posts:
            raise AssertionError(
                f"fixture recorded {len(posts)} requests or unexpected POST parameters"
            )
        if any(item in str(displayed) for item in step["forbidden"]):
            raise AssertionError("forbidden response content was visible")
        if step["route"] == "details" and required.endswith("details"):
            herdr("pane", "send-keys", pane, "esc")
        print(
            f"PASS {case['name']} / {step['route']} / {step['postCount']} POST / {step['state']} / {required}",
            flush=True,
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument(
        "--case", action="append", help="Run a named case. Repeat to select more cases."
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from an authorized Herdr pane.")
    supplied = args.executable.absolute()
    executable = supplied.resolve(strict=True)
    with executable.open("rb") as binary:
        digest = hashlib.file_digest(binary, "sha256").hexdigest()
    version = subprocess.run(
        [str(supplied), "--version"],
        capture_output=True,
        check=True,
        text=True,
        timeout=15,
    ).stdout.strip()
    print(f"{version} · SHA256 {digest} · {executable}", flush=True)
    cases = json.loads(MATRIX.read_text(encoding="utf-8"))
    names = {case["name"] for case in cases}
    if args.case and set(args.case) - names:
        parser.error("Unknown case name.")
    failures = 0
    with tempfile.TemporaryDirectory(prefix="xcsh-assistant-herdr-") as directory:
        root = Path(directory)
        with FixtureServer(root) as fixture:
            worker = threading.Thread(target=fixture.serve_forever, daemon=True)
            worker.start()
            try:
                for case in cases:
                    if args.case and case["name"] not in args.case:
                        continue
                    pane = json.loads(
                        herdr(
                            "pane",
                            "split",
                            "--current",
                            "--direction",
                            "right",
                            "--cwd",
                            directory,
                            "--no-focus",
                        )
                    )["result"]["pane"]["pane_id"]
                    try:
                        run_case(pane, supplied, root, fixture, case)
                    except AssertionError as error:
                        failures += 1
                        print(f"FAIL {case['name']} / {error}", flush=True)
                    finally:
                        herdr("pane", "close", pane)
            finally:
                fixture.shutdown()
                worker.join(timeout=5)
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
