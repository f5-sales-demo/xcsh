# CLI diagnostics and subprocesses are intentional. The caller selects the installed binary.
# ruff: noqa: D102, D107, EM101, EM102, S603, S607, T201, TRY003
"""Run the Assistant prompt matrix against an installed xcsh via its Herdr TUI."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import socket
import ssl
import subprocess
import tempfile
import threading
import time
from contextlib import suppress
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import TYPE_CHECKING, cast

if TYPE_CHECKING:
    from collections.abc import Callable

MATRIX = Path(__file__).resolve().parents[1] / "test/fixtures/ai-assistant-prompts.json"
ASSISTANT_PROFILE_ID = "10000000-0000-4000-8000-000000000001"
LEGACY_PROFILE_VERSION = 2
IMMUTABLE_PROFILE_VERSION = 3
CONTEXT_IDS_RELEASE = (26, 13)
ANSWER_TYPE = "f5-xc-ai-assistant"
QUERY_LIMIT = 2048
ANSWERS = {
    "guidance": ("generic_response", "Inspect the request log."),
    "event": ("explain_log", "The fixture event was blocked."),
    "follow-up": ("explain_log", "The recorded action was block."),
    "filter": ("gen_dashboard_filter", "Filtered blocked POST requests."),
    "posture": ("site_analysis_response", "The fixture site is healthy."),
}


def response_for(fixture: str) -> tuple[int, bytes]:
    """Return the synthetic HTTP response selected for this step."""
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
    """Record requests independently of the terminal and session journal."""

    daemon_threads = True

    def __init__(
        self, root: Path, handler: type[BaseHTTPRequestHandler] | None = None
    ) -> None:
        self.fixture = ""
        self.posts: list[tuple[str, dict[str, str]]] = []
        self.lock = threading.Lock()
        super().__init__(("127.0.0.1", 0), handler or FixtureHandler)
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
    """Serve the loopback-only HTTPS fixture."""

    def log_message(self, *_args: object) -> None:
        pass

    def reply(self, status: int, payload: bytes) -> None:
        """Return JSON or the bytes specified by a malformed-response fixture."""
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        # Cancellation and oversized response handling can close the connection.
        with suppress(OSError):
            self.wfile.write(payload)

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        """Serve the synthetic namespace inventory used during activation."""
        names = [
            {"name": name, "metadata": {"name": name}}
            for name in ("example-lab", "example-other-lab")
        ]
        self.reply(200, json.dumps({"items": names}).encode())

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        """Record the actual request before sending the selected response."""
        length = int(self.headers.get("Content-Length", "0"))
        if length < 1 or length > 64 * 1024:
            self.reply(400, b"{}")
            return
        body = json.loads(self.rfile.read(length))
        server = cast("FixtureServer", self.server)
        with server.lock:
            server.posts.append((self.path, body))
            fixture = server.fixture
        if fixture == "transport":
            with suppress(OSError):
                self.connection.shutdown(socket.SHUT_RDWR)
            return
        if fixture in {"delayed", "timeout"}:
            time.sleep(35 if fixture == "timeout" else 4)
            fixture = "guidance"
        self.reply(*response_for(fixture))


def herdr(*args: str) -> str:
    """Send an action to the caller's existing Herdr server."""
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
    """Read only the visible part of the dedicated case pane."""
    raw = herdr(
        "pane", "read", pane, "--source", "visible", "--format", "text", "--raw"
    )
    return re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw)


def capture(
    evidence: Callable[[dict], None] | None,
    pane: str,
    label: str,
    stage: str,
    **facts: object,
) -> None:
    """Bind rendered and unwrapped terminal output to the observed step."""
    if evidence is None:
        return
    evidence(
        {
            "time": time.time(),
            "case": label,
            "stage": stage,
            "visible": screen(pane),
            "unwrapped": herdr(
                "pane",
                "read",
                pane,
                "--source",
                "recent-unwrapped",
                "--lines",
                "60",
                "--raw",
            ),
            **(
                {
                    "ansi": herdr(
                        "pane", "read", pane, "--source", "visible", "--ansi", "--raw"
                    )
                }
                if stage in {"settled", "failure"}
                else {}
            ),
            **facts,
        }
    )


def extra_cases() -> list[dict]:
    """Exercise the UTF-8 limit and a cross-family comparison in the terminal."""
    cases = []
    prefix = "How do I investigate HTTP request logs? "
    for size in (QUERY_LIMIT - 1, QUERY_LIMIT, QUERY_LIMIT + 1):
        pairs, remainder = divmod(size - len(prefix.encode()), len("é".encode()))
        prompt = prefix + "é" * pairs + "x" * remainder
        accepted = size <= QUERY_LIMIT
        step = {
            "prompt": f"Ask the F5 XC AI Assistant: {prompt}",
            "route": "ask",
            "postCount": int(accepted),
            "state": "success" if accepted else "error",
            "required": "Inspect the request log."
            if accepted
            else "2048-byte query limit",
            "forbidden": [],
            "fixture": "guidance",
        }
        if accepted:
            step["request"] = {"namespace": "example-lab", "current_query": prompt}
        cases.append(
            {
                "name": f"utf8-{size}",
                "context": {
                    "tenant": "example-lab",
                    "namespace": "example-lab",
                    "model": None,
                },
                "steps": [step],
            }
        )
    filter_question = (
        "Show blocked POST requests for load balancer example-lb in the last 24 hours"
    )
    cases.append(
        {
            "name": "cross-family-comparison-without-model",
            "context": {
                "tenant": "example-lab",
                "namespace": "example-lab",
                "model": None,
            },
            "steps": [
                {
                    "prompt": f"Ask the F5 XC AI Assistant: {filter_question}, and compare the answer with MCN site posture.",
                    "route": "ask",
                    "postCount": 1,
                    "state": "success",
                    "required": "Connect a chat model with /login to compare",
                    "forbidden": ["The fixture site is healthy."],
                    "fixture": "filter",
                    "request": {
                        "namespace": "example-lab",
                        "current_query": filter_question,
                    },
                }
            ],
        }
    )
    return cases


def pane_geometry(pane: str) -> dict:
    """Use the attached client's actual layout and preserve its focus."""
    layout = json.loads(herdr("pane", "layout", "--pane", pane))["result"]["layout"]
    geometry = next(item for item in layout["panes"] if item["pane_id"] == pane)
    if geometry["focused"]:
        raise AssertionError("fixture pane took focus")
    return geometry["rect"]


def pane_shows(pane: str, text: str) -> bool:
    """Match a startup marker on the dedicated pane."""
    return text in screen(pane)


def transcript(root: Path) -> list[dict]:
    """Count persisted Assistant messages independently of screen redraws."""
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
    """Wait for a bounded observable condition."""
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        result = predicate()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(label)


def verify_primary_api(step: dict, entries: list[dict]) -> None:
    """Confirm the primary agent obtained successful XC API tool evidence."""
    messages = [entry.get("message", {}) for entry in entries]
    tool_calls = [
        part
        for message in messages
        if message.get("role") == "assistant"
        for part in message.get("content", [])
        if part.get("type") == "toolCall"
    ]
    if any(call.get("name") == "xcsh_ai_assistant" for call in tool_calls):
        raise AssertionError("ordinary XC question also called the secondary Assistant")
    calls = {
        part["id"]: part.get("arguments", {})
        for part in tool_calls
        if part.get("name") == "xcsh_api"
    }
    results = [
        calls[message["toolCallId"]]
        for message in messages
        if message.get("role") == "toolResult"
        and not message.get("isError")
        and message.get("toolCallId") in calls
    ]
    if not results:
        raise AssertionError(
            "ordinary XC question had no successful XC API tool result"
        )
    if resource := step.get("apiDetail"):
        pattern = rf"/api/config/namespaces/[^/]+/{re.escape(resource)}/[^/?]+"
        paths = [
            path
            for args in results
            for path in [args.get("path"), *(args.get("paths") or [])]
            if isinstance(path, str)
        ]
        if not any(re.search(pattern, path) for path in paths):
            raise AssertionError(
                "configuration question did not read a resource detail"
            )


def visible_text(text: str) -> str:
    """Normalize whitespace introduced by wrapping."""
    return " ".join(text.split())


def executable_version(executable: Path) -> str:
    """Read the version from the signed binary selected for the fixture."""
    return subprocess.run(
        [str(executable), "--version"],
        capture_output=True,
        check=True,
        text=True,
        timeout=15,
    ).stdout.strip()


def context_profile_version(version: str) -> int:
    """Choose the profile contract implemented by the selected release."""
    match = re.fullmatch(r"xcsh/(\d+)\.(\d+)\.\d+(?:[-+][^\s]+)?", version)
    if not match:
        raise AssertionError("installed xcsh returned an unrecognized version")
    return (
        IMMUTABLE_PROFILE_VERSION
        if tuple(map(int, match.groups())) >= CONTEXT_IDS_RELEASE
        else LEGACY_PROFILE_VERSION
    )


def write_fixture_profile(
    directory: Path, identifier: str, version: int, fields: dict[str, object]
) -> None:
    """Write a synthetic profile in the selected release's saved format."""
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    identity_field = "id" if version == IMMUTABLE_PROFILE_VERSION else "name"
    profile = {**fields, identity_field: identifier, "version": version}
    (directory / f"{identifier}.json").write_text(json.dumps(profile), encoding="utf-8")


def fixture_selectors(
    executable: Path, root: Path, version: int, identifiers: tuple[str, ...]
) -> dict[str, str]:
    """Read the public selectors for the isolated saved profiles."""
    if version == LEGACY_PROFILE_VERSION:
        return {identifier: identifier for identifier in identifiers}
    env = {
        "HOME": str(root),
        "PATH": os.environ["PATH"],
        "PI_CODING_AGENT_DIR": str(root / "agent"),
        **{
            f"XDG_{kind.upper()}_HOME": str(root / kind)
            for kind in ("config", "cache", "data", "state")
        },
    }
    output = subprocess.run(
        [str(executable), "context", "list", "--json"],
        cwd=root,
        env=env,
        capture_output=True,
        check=True,
        timeout=15,
        text=True,
    ).stdout
    available = {
        row["target"]["name"]: row["selector"]
        for row in json.loads(output)
        if row.get("selector")
    }
    return {identifier: available[identifier] for identifier in identifiers}


def launch_case(
    pane: str,
    executable: Path,
    root: Path,
    fixture: FixtureServer,
    case: dict,
    profile_version: int,
) -> Path:
    """Launch the installed executable with isolated fixture configuration."""
    case_root = root / case["name"]
    config = case_root / "config"
    contexts = config / "xcsh/contexts"
    case_root.mkdir(mode=0o700)
    sessions = case_root / "sessions"
    sessions.mkdir()
    profile = {
        "apiUrl": fixture.url,
        "apiToken": "fixture-only",
        "defaultNamespace": case["context"]["namespace"],
    }
    write_fixture_profile(contexts, ASSISTANT_PROFILE_ID, profile_version, profile)
    selectors = fixture_selectors(
        executable, case_root, profile_version, (ASSISTANT_PROFILE_ID,)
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
        f"--context={selectors[ASSISTANT_PROFILE_ID]}",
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
    return sessions


def has_new_post(fixture: FixtureServer, first_post: int) -> bool:
    """Check that the fixture has received the active POST."""
    with fixture.lock:
        return len(fixture.posts) > first_post


def run_case(  # pylint: disable=too-many-locals
    pane: str,
    executable: Path,
    root: Path,
    fixture: FixtureServer,
    case: dict,
    evidence: Callable[[dict], None] | None,
    profile_version: int,
) -> None:
    """Match each submitted turn against both independent evidence sources."""
    sessions = launch_case(pane, executable, root, fixture, case, profile_version)
    wait_for(
        lambda: any(
            marker in screen(pane)
            for marker in ("Choose a model", "Connect a model provider", "idle")
        ),
        20,
        "no-model startup did not reach the editor",
    )
    previous_answers = 0
    for turn, step in enumerate(case["steps"], 1):
        label = case["name"]
        with fixture.lock:
            first_post = len(fixture.posts)
            fixture.fixture = step.get("fixture", "")
        capture(evidence, pane, label, "composer", turn=turn)
        herdr("pane", "send-text", pane, step["prompt"])
        capture(evidence, pane, label, "draft", turn=turn, input=["send-text"])
        herdr("pane", "send-keys", pane, "enter")
        capture(evidence, pane, label, "submitted", turn=turn, input=["enter"])
        if control := step.get("afterPost"):
            wait_for(
                partial(has_new_post, fixture, first_post),
                8,
                "fixture did not receive the pending POST",
            )
            if key := control.get("key"):
                capture(
                    evidence,
                    pane,
                    label,
                    "in-flight",
                    turn=turn,
                    posts=1,
                    next_input=[key],
                )
                herdr("pane", "send-keys", pane, key)
            else:
                capture(
                    evidence,
                    pane,
                    label,
                    "in-flight",
                    turn=turn,
                    posts=1,
                    next_input=["submit scope change"],
                )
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
        if step.get("fixture") == "delayed":
            # Allow the fixture's late result to arrive before counting logical answers.
            time.sleep(4.1)
            displayed = screen(pane)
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
        capture(
            evidence,
            pane,
            label,
            "settled",
            turn=turn,
            posts=len(posts),
            journal_answers=len(entries),
            journal_answer=entries[-1]["content"] if is_answer else None,
            request_paths=[path for path, _ in posts],
        )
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
        if step["route"] == "other" and case["context"]["model"] is None:
            # The model readiness warning intentionally preserves the rejected draft.
            herdr("pane", "send-keys", pane, "ctrl+u")
        print(
            f"PASS {case['name']} / {step['route']} / {step['postCount']} POST "
            f"/ {step['state']} / {required}",
            flush=True,
        )


def main() -> int:  # pylint: disable=too-many-locals
    """Run the selected matrix cases and release all temporary state."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--executable", required=True, type=Path)
    parser.add_argument(
        "--case", action="append", help="Run a named case. Repeat to select more cases."
    )
    parser.add_argument("--direction", choices=("right", "down"), default="right")
    parser.add_argument(
        "--evidence", type=Path, help="Write a new private JSONL terminal trace."
    )
    args = parser.parse_args()
    if os.environ.get("HERDR_ENV") != "1":
        parser.error("Run from an authorized Herdr pane.")
    supplied = args.executable.absolute()
    executable = supplied.resolve(strict=True)
    with executable.open("rb") as binary:
        digest = hashlib.file_digest(binary, "sha256").hexdigest()
    version = executable_version(supplied)
    profile_version = context_profile_version(version)
    print(f"{version} · SHA256 {digest} · {executable}", flush=True)
    cases = json.loads(MATRIX.read_text(encoding="utf-8")) + extra_cases()
    names = {case["name"] for case in cases}
    if args.case and set(args.case) - names:
        parser.error("Unknown case name.")
    failures = 0

    def record(event: dict) -> None:
        if args.evidence:
            with args.evidence.open("a", encoding="utf-8") as trace:
                trace.write(json.dumps(event, ensure_ascii=False) + "\n")

    if args.evidence:
        fd = os.open(args.evidence, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        record(
            {
                "stage": "artifact",
                "version": version,
                "sha256": digest,
                "direction": args.direction,
            }
        )
    with tempfile.TemporaryDirectory(prefix="xcsh-assistant-herdr-") as directory:
        root = Path(directory)
        shell_ready = "xcsh assistant fixture shell ready"
        shell_options: tuple[str, ...] = ()
        if Path(os.environ.get("SHELL", "")).name == "zsh":
            # A fresh pane can accept input before the user's shell finishes starting.
            # Use an isolated login environment and wait for its explicit ready marker.
            (root / ".zshrc").write_text(
                f"print -r -- {shlex.quote(shell_ready)}\n", encoding="utf-8"
            )
            shell_options = ("--env", f"ZDOTDIR={root}")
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
                            args.direction,
                            "--cwd",
                            directory,
                            "--no-focus",
                            *shell_options,
                        )
                    )["result"]["pane"]["pane_id"]
                    try:
                        if shell_options:
                            wait_for(
                                partial(pane_shows, pane, shell_ready),
                                20,
                                "the dedicated fixture shell did not reach its ready marker",
                            )
                        record(
                            {
                                "stage": "layout",
                                "case": case["name"],
                                **pane_geometry(pane),
                            }
                        )
                        run_case(
                            pane,
                            supplied,
                            root,
                            fixture,
                            case,
                            record if args.evidence else None,
                            profile_version,
                        )
                    except AssertionError as error:
                        failures += 1
                        capture(
                            record if args.evidence else None,
                            pane,
                            case["name"],
                            "failure",
                            error=str(error),
                        )
                        print(f"FAIL {case['name']} / {error}", flush=True)
                    finally:
                        herdr("pane", "close", pane)
            finally:
                fixture.shutdown()
                worker.join(timeout=5)
    return int(bool(failures))


if __name__ == "__main__":
    raise SystemExit(main())
