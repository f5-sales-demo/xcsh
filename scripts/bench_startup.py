"""Replay launch-time typing and a first local model request in a disposable PTY."""

import argparse
import collections
import contextlib
import fcntl
import hashlib
import http.server
import json
import math
import os
import pty
import re
import select
import signal
import statistics
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from collections.abc import Iterator
from pathlib import Path

# Direct script execution puts scripts/ on sys.path.
# pylint: disable=import-error
from installed_agent_acceptance.background_poll import certificate
from installed_agent_acceptance.common import CONTEXT_A
from installed_agent_acceptance.fixtures import Fixture as TenantFixture
from installed_agent_acceptance.profiles import save_contexts

# pylint: enable=import-error

REPLAY_TIMEOUT = 30
LAUNCH_KEYS = 3
FIRST_KEY_SECONDS = 0.05
KEY_INTERVAL = 0.1
PROJECT_GUIDANCE = "REPLAY_PROJECT_GUIDANCE"
TURN_MARKER = b"REPLAY_DONE"
FIRST_MARKER = b"REPLAY_FIRST"
LOCAL_MARKER = "I\u2019m xcsh".encode()
COLLECTOR_DELAY = 3
METRICS = (
    "editable_ms",
    "max_postpaint_key_ms",
    "first_request_ms",
    "request_to_visible_ms",
    "first_visible_ms",
    "first_turn_ms",
)

KEYS = "zqjkvwbfhy"
MODELS = ("gpt-6.2-luna", "gpt-6.2-terra", "gpt-6.2-sol")
SYNTHETIC_PROFILE_VALUE = "STARTUP_PRIVATE_PROFILE_FIXTURE"
LOCAL_QUESTIONS = {
    "identity": ("Who are you?", LOCAL_MARKER),
    "profile": ("What is my name?", SYNTHETIC_PROFILE_VALUE.encode()),
    "classifier": (
        "Could you tell me the name you have on my profile?",
        SYNTHETIC_PROFILE_VALUE.encode(),
    ),
}
ESCAPES = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\\\)")
COLLECTOR = """
export default function (api) {
    api.personProfile.registerCollector({
        id: "startup-replay", name: "Startup replay",
        available: async () => true,
        collect: async () => {
            await Bun.spawn(["gcloud", "auth", "list"], {stdout: "ignore", stderr: "ignore"}).exited;
            return {facts: {}, observations: []};
        }
    });
}
"""


class FixtureServer(http.server.ThreadingHTTPServer):
    """Record request timing, payload sizes, and counts."""

    requests: list[float]
    connections: list[str]
    payloads: list[dict]

    def handle_error(self, request: object, client_address: object) -> None:
        """Ignore connections closed by the child during shutdown."""


class Fixture(http.server.BaseHTTPRequestHandler):
    """Serve a local model response and reject external proxy connections."""

    server: FixtureServer

    def log_message(self, *args: object) -> None:
        """Keep request details out of benchmark output."""

    def do_CONNECT(self) -> None:  # pylint: disable=invalid-name
        """Record an attempted external connection."""
        self.server.connections.append(self.path.split(":")[0])
        self.send_error(503)

    def do_GET(self) -> None:  # pylint: disable=invalid-name
        """Advertise only the scripted model family."""
        if self.path != "/v1/models":
            self.send_error(404)
            return
        body = json.dumps(
            {
                "object": "list",
                "data": [{"id": model, "object": "model"} for model in MODELS],
            }
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # pylint: disable=invalid-name,too-many-locals
        """Stream a synthetic assistant response."""
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = json.loads(raw)
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        received = time.monotonic()
        messages = body.get("messages", [])
        prompt = [
            msg["content"] for msg in messages if msg["role"] in {"system", "developer"}
        ]
        conversation = [
            msg for msg in messages if msg["role"] not in {"system", "developer"}
        ]

        def size(value: object) -> int:
            return len(
                json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()
            )

        tools = body.get("tools", [])
        tool_sizes = {}
        for tool in tools:
            function = tool.get("function", tool)
            tool_sizes[function["name"]] = {
                "bytes": size(tool),
                "description_bytes": size(function.get("description", "")),
                "schema_bytes": size(function.get("parameters", {})),
            }
        project_bytes = sum(
            size(section)
            for text in prompt
            if isinstance(text, str)
            for section in re.findall(
                rf"{PROJECT_GUIDANCE}:begin.*?{PROJECT_GUIDANCE}:end",
                text,
                re.DOTALL,
            )
        )
        tool_results = [msg for msg in conversation if msg["role"] == "tool"]
        classifier = b"Classify one question about the current xcsh" in raw

        self.server.payloads.append(
            {
                "prompt_bytes": size(prompt),
                "project_guidance_bytes": project_bytes,
                "tool_bytes": size(tools),
                "message_bytes": size(conversation),
                "history_bytes": sum(
                    size(msg) for msg in conversation[:-1] if msg["role"] != "tool"
                ),
                "tool_result_bytes": sum(map(size, tool_results)),
                "wire_bytes": len(raw),
                "tools": tool_sizes,
                "private_profile_matches": raw.count(SYNTHETIC_PROFILE_VALUE.encode()),
                "identity_classifier": int(classifier),
            }
        )
        self.server.requests.append(received)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        text = (
            '{"field":"name","action":"read"}'
            if classifier
            else FIRST_MARKER.decode() + " " + TURN_MARKER.decode()
        )
        for delta, reason in [
            ({"role": "assistant", "content": text}, None),
            ({}, "stop"),
        ]:
            data = {
                "id": "replay",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": body["model"],
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(b"data: " + json.dumps(data).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def fixture_environment(root: Path, delay: int, port: int) -> dict[str, str]:  # pylint: disable=too-many-locals
    """Prepare tool stubs and a local model in an empty profile."""
    agent = root / "agent"
    bins = root / "bin"
    agent.mkdir()
    bins.mkdir()
    (root / "collector.ts").write_text(COLLECTOR)
    probes = root / "probes"
    for name in (
        "gcloud",
        "aws",
        "az",
        "glab",
        "lspci",
        "wmic",
        "systemextensionsctl",
        "python",
        "python3",
        "typescript-language-server",
    ):
        probe = bins / name
        probe.write_text(
            '#!/bin/sh\nprintf "%s\\n" "${0##*/}" >> "$REPLAY_PROBES"\n'
            'if [ "${0##*/}" = gcloud ]; then sleep "$REPLAY_DELAY"; fi\nexit 1\n'
        )
        probe.chmod(0o700)
    endpoint = f"http://127.0.0.1:{port}"
    base = endpoint + "/v1"
    key = "synthetic-provider-key"

    def binding(*parts: str) -> str:
        return hashlib.sha256(
            json.dumps(parts, separators=(",", ":")).encode()
        ).hexdigest()

    receipts = (
        agent / "litellm-audit" / binding(base, base, endpoint + "/anthropic", key)
    )
    receipts.mkdir(parents=True, mode=0o700)
    for model in MODELS:
        (receipts / f"{binding(model)}.json").write_text(
            json.dumps(
                {
                    "id": model,
                    "version": 1,
                    "checkedAt": int(time.time() * 1000),
                    "base": binding(base),
                    "status": "agent",
                    "transport": "openai-completions",
                }
            )
        )
    (agent / "models.yml").write_text(
        json.dumps(
            {
                "configVersion": 2,
                "providers": {
                    "litellm": {
                        "api": "openai-completions",
                        "apiKey": key,
                        "baseUrl": base,
                        "discovery": {"type": "openai-compat", "baseUrl": base},
                    }
                },
            }
        )
    )
    (agent / "config.yml").write_text(
        json.dumps(
            {
                "routing": {"defaultModelFamily": "litellm/openai"},
                "modelProviderAllowlist": ["litellm"],
                "marketplace": {"autoUpdate": "off"},
                "startup": {"checkUpdate": False},
                "lsp": {"enabled": True},
            }
        )
    )
    profile_dir = root / ".xcsh"
    profile_dir.mkdir(mode=0o700)
    person = profile_dir / "user-profile.json"
    timestamp = "2025-01-01T00:00:00.000Z"
    person.write_text(
        json.dumps(
            {
                "schemaVersion": 2,
                "revision": 1,
                "state": "ready",
                "facts": {"givenName": SYNTHETIC_PROFILE_VALUE},
                "provenance": {
                    "givenName": {
                        "owner": "user",
                        "source": "conversation",
                        "observedAt": timestamp,
                    }
                },
                "observations": [],
                "suppressed": {},
                "configuredSources": ["startup-replay"],
                "discoveryMode": "configured",
            }
        )
    )
    person.chmod(0o600)
    project = root / "project"
    project.mkdir()
    (project / "tsconfig.json").write_text("{}")
    guidance = (
        f"{PROJECT_GUIDANCE}:begin\n"
        "Use the synthetic project fixture.\n"
        f"{PROJECT_GUIDANCE}:end\n"
    )
    for name in ("AGENTS.md", "XCSH.md"):
        (project / name).write_text(guidance)
    profile = root / "profile"
    env = {
        "HOME": str(root),
        "PI_CODING_AGENT_DIR": str(agent),
        "TERM": "xterm-256color",
        "PATH": str(bins) + os.pathsep + os.environ["PATH"],
        "LANG": "en_US.UTF-8",
        "PI_STARTUP_PROFILE": "1",
        "PI_STARTUP_PROFILE_FILE": str(profile),
        "REPLAY_PROBES": str(probes),
        "REPLAY_DELAY": str(delay),
        "XCSH_ROUTING_BENCHMARK_TRACE": str(root / "turn.jsonl"),
        "HTTP_PROXY": endpoint,
        "HTTPS_PROXY": endpoint,
        "NO_PROXY": "127.0.0.1,localhost",
    }
    # The verified prototype launcher can pin an exact build via environment.
    if "XCSH_PROTOTYPE_BUILD_ID" in os.environ:
        env["XCSH_PROTOTYPE_BUILD_ID"] = os.environ["XCSH_PROTOTYPE_BUILD_ID"]
    for kind in ("CACHE", "CONFIG", "DATA", "STATE", "RUNTIME"):
        env[f"XDG_{kind}_{'DIR' if kind == 'RUNTIME' else 'HOME'}"] = str(
            root / kind.lower()
        )
    return env


def replay(  # pylint: disable=too-many-arguments,too-many-locals
    binary: Path,
    root: Path,
    env: dict[str, str],
    server: FixtureServer,
    session_options: list[str],
    *,
    local: tuple[str, bytes] | None,
) -> dict:
    """Run a launch against an isolated fixture and explicit session options."""
    server.requests.clear()
    server.connections.clear()
    server.payloads.clear()
    trace = root / "turn.jsonl"
    trace.unlink(missing_ok=True)
    command = [
        str(binary),
        "--no-title",
        "--extension",
        str(root / "collector.ts"),
        *session_options,
    ]
    with binary.open("rb") as executable:
        if executable.read(96).startswith(
            b"#!/usr/bin/env python3\n# Owned by xcsh prototype workflow\n"
        ):
            command.insert(0, sys.executable)
    slave: int | None
    master, slave = pty.openpty()
    proc = None
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))
        attrs = termios.tcgetattr(slave)
        attrs[3] &= ~termios.ECHO
        termios.tcsetattr(slave, termios.TCSANOW, attrs)
        start = time.monotonic()
        # Popen.__exit__ waits without a deadline. stop_replay closes the PTY and bounds that wait.
        # pylint: disable-next=consider-using-with
        proc = subprocess.Popen(  # noqa: S603 - caller selects the exact executable under test
            command,
            cwd=root / "project",
            env=env,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
        )
        os.close(slave)
        slave = None
        result = measure(proc, master, start, server, trace, local=local)
    finally:
        if slave is not None:
            os.close(slave)
        stop_replay(proc, master)
    result["profile_marks_ms"] = {
        label: float(at)
        for at, label in re.findall(
            r"^\s*([\d.]+) ms\s+\([^)]*\)\s+(.+)$",
            (root / "profile").read_text(),
            re.MULTILINE,
        )
    }
    probes = root / "probes"
    result["processes"] = (
        dict(collections.Counter(probes.read_text().splitlines()))
        if probes.exists()
        else {}
    )
    return result


def stop_replay(proc: subprocess.Popen | None, master: int) -> None:
    """Drain the final frame and close the PTY before waiting for process exit."""
    try:
        if proc is not None and proc.poll() is None:
            with contextlib.suppress(OSError):
                os.write(master, b"\x04")
                deadline = time.monotonic() + 4
                while proc.poll() is None and time.monotonic() < deadline:
                    if select.select([master], [], [], 0.05)[0] and not os.read(
                        master, 65536
                    ):
                        break
    finally:
        os.close(master)
        if proc is not None and proc.poll() is None:
            for stop_signal in (signal.SIGTERM, signal.SIGKILL):
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(proc.pid, stop_signal)
            proc.wait(timeout=3)


def measure(  # pylint: disable=too-many-arguments,too-many-locals,too-many-branches
    proc: subprocess.Popen,
    master: int,
    start: float,
    server: FixtureServer,
    trace: Path,
    *,
    local: tuple[str, bytes] | None,
) -> dict:
    """Measure rendered input, first request and first returned content."""
    raw = b""
    sent: list[float] = []
    rendered: list[float] = []
    submitted = None
    first_visible = None
    done = False
    next_probe = start + FIRST_KEY_SECONDS
    first_marker = local[1] if local else FIRST_MARKER
    final_marker = local[1] if local else TURN_MARKER
    while time.monotonic() - start < REPLAY_TIMEOUT:
        now = time.monotonic()
        if len(rendered) < LAUNCH_KEYS and now >= next_probe:
            # Ctrl+U clears a partly received launch draft before the next probe.
            os.write(master, b"\x15" + KEYS[:LAUNCH_KEYS].encode())
            sent = [now] * LAUNCH_KEYS
            rendered.clear()
            raw = b""
            next_probe = now + 0.5
        if (
            len(rendered) >= LAUNCH_KEYS
            and len(sent) < len(KEYS)
            and now - sent[-1] > KEY_INTERVAL
        ):
            os.write(master, KEYS[len(sent)].encode())
            sent.append(now)
        if len(rendered) == len(KEYS) and submitted is None:
            raw = b""
            if local:
                os.write(master, b"\x15" + local[0].encode())
            os.write(master, b"\r")
            submitted = now
        if proc.poll() is not None:
            message = f"xcsh exited {proc.returncode} before replay completed"
            raise RuntimeError(message)
        if select.select([master], [], [], 0.01)[0]:
            raw = (raw + os.read(master, 65536))[-524288:]
            plain = ESCAPES.sub(b"", raw)
            frame = time.monotonic()
            for length in range(len(rendered) + 1, len(sent) + 1):
                if KEYS[:length].encode() not in plain:
                    break
                rendered.append(frame)
            if submitted and (local or server.requests):
                if first_visible is None and first_marker in plain:
                    first_visible = frame
                done = final_marker in plain
        if done and first_visible is not None and trace.exists():
            events = [
                json.loads(line)
                for line in trace.read_bytes().splitlines(keepends=True)
                if line.endswith(b"\n")
            ]
            if any(event["type"] == "ready" for event in events):
                break
    else:
        message = (
            f"replay timed out, keys sent={len(sent)}, drawn={len(rendered)}, "
            f"first requests={len(server.requests)}, "
            f"input ready={(trace.parent / 'profile').exists()}"
        )
        raise RuntimeError(message)

    if submitted is None or first_visible is None:
        message = "replay completed without submission and response timestamps"
        raise RuntimeError(message)

    def ms(seconds: float) -> float:
        return round(1000 * seconds, 1)

    first = server.requests[0] if server.requests else None
    return {
        "editable_ms": ms(rendered[2] - start),
        "max_postpaint_key_ms": max(
            ms(a - b) for a, b in zip(rendered[3:], sent[3:], strict=True)
        ),
        "first_request_ms": ms(first - submitted) if first is not None else None,
        "request_to_visible_ms": ms(first_visible - first)
        if first is not None
        else None,
        "first_visible_ms": ms(first_visible - submitted),
        "first_turn_ms": ms(time.monotonic() - submitted),
        "keys": len(rendered),
        "proxy_hosts": len(set(server.connections)),
        "provider_requests": len(server.requests),
        "identity_classifier_requests": sum(
            p["identity_classifier"] for p in server.payloads
        ),
        **{
            key: value
            for key, value in (server.payloads[0] if server.payloads else {}).items()
            if key != "identity_classifier"
        },
        "private_profile_matches": sum(
            p["private_profile_matches"] for p in server.payloads
        ),
        "turn_wire_bytes": sum(p["wire_bytes"] for p in server.payloads),
        "estimated_turn_wire_tokens": math.ceil(
            sum(p["wire_bytes"] for p in server.payloads) / 4
        ),
        "turn_prompt_bytes": sum(p["prompt_bytes"] for p in server.payloads),
        "turn_tool_bytes": sum(p["tool_bytes"] for p in server.payloads),
        "turn_project_guidance_bytes": sum(
            p["project_guidance_bytes"] for p in server.payloads
        ),
        "turn_history_bytes": sum(p["history_bytes"] for p in server.payloads),
        "turn_tool_result_bytes": sum(p["tool_result_bytes"] for p in server.payloads),
        "identity_timings": [
            {key: event[key] for key in ("type", "elapsedMs") if key in event}
            for event in events
            if event["type"]
            in (
                "xcsh_identity_classifier",
                "xcsh_identity_read",
                "xcsh_identity_reasoning",
            )
        ],
    }


def run_sample(  # pylint: disable=too-many-locals
    binary: Path,
    delay: int,
    server: FixtureServer,
    cohort: str,
    tenant: tuple[TenantFixture, Path] | None,
) -> dict:
    """Warm or seed the exact session before recording the measured launch."""
    with tempfile.TemporaryDirectory(prefix="xcsh-startup-") as scratch:
        root = Path(scratch)
        env = fixture_environment(root, delay, server.server_port)
        args = ["--no-session"]
        if cohort == "warm":
            replay(binary, root, env, server, args, local=None)
        if cohort == "resume":
            session_dir = root / "sessions"
            args = ["--session-dir", str(session_dir)]
            replay(binary, root, env, server, args, local=None)
            journals = list(session_dir.rglob("*.jsonl"))
            if len(journals) != 1:
                message = "seed launch did not produce one resumable journal"
                raise RuntimeError(message)
            args.append(f"--resume={journals[0]}")
        if tenant is not None:
            fixture, cert = tenant
            contexts = root / "config/xcsh/login-profiles"
            contexts.mkdir(parents=True, mode=0o700)
            save_contexts(contexts, root / "project", fixture)
            env["NODE_EXTRA_CA_CERTS"] = str(cert)
            args = [
                "--login-profile",
                CONTEXT_A,
                "--session-dir",
                str(root / "sessions"),
            ]
        result = replay(
            binary, root, env, server, args, local=LOCAL_QUESTIONS.get(cohort)
        )
        if tenant is not None and not any(
            (root / "sessions/.tenant-workspaces").rglob("*.jsonl")
        ):
            # Explicit session directories may leave the tenant workspace branch elsewhere.
            journals = list(
                (root / "agent/sessions/.tenant-workspaces").rglob("*.jsonl")
            )
            if not journals:
                message = (
                    "the selected context did not produce a tenant workspace journal"
                )
                raise RuntimeError(message)
        return result


@contextlib.contextmanager
def start_tenant_fixture() -> Iterator[tuple[TenantFixture, Path]]:
    """Start the installed acceptance fixture with a temporary loopback certificate."""
    with tempfile.TemporaryDirectory(prefix="xcsh-startup-tenant-") as scratch:
        root = Path(scratch)
        cert_dir = root / "tls"
        cert_dir.mkdir()
        certificate(cert_dir)
        fixture = TenantFixture(root, cert_dir, "explicit", shared_profiles=True)
        try:
            yield fixture, cert_dir / "certificate.pem"
        finally:
            fixture.close()


def distribution(values: list[float]) -> dict:
    """Report observed sample count, median and nearest-rank p95."""
    if not values:
        return {"n": 0}
    return {
        "n": len(values),
        "p50": statistics.median(values),
        "p95": sorted(values)[math.ceil(len(values) * 0.95) - 1],
    }


def main() -> None:  # pylint: disable=too-many-locals
    """Print one sanitized JSON record per launch and the paired timing summary."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--candidate", type=Path)
    parser.add_argument("--pairs", type=int, default=5)
    parser.add_argument(
        "--cohort",
        choices=("fresh", "warm", "resume", "tenant", *LOCAL_QUESTIONS),
        default="fresh",
    )
    parser.add_argument(
        "--delay", type=int, choices=(0, COLLECTOR_DELAY), action="append"
    )
    parser.add_argument("--summary-only", action="store_true")
    args = parser.parse_args()
    if args.pairs < 1:
        parser.error("--pairs must be positive")
    delays = list(dict.fromkeys(args.delay or [0, COLLECTOR_DELAY]))
    with contextlib.ExitStack() as stack:
        server = stack.enter_context(FixtureServer(("127.0.0.1", 0), Fixture))
        tenant = (
            stack.enter_context(start_tenant_fixture())
            if args.cohort == "tenant"
            else None
        )
        server.requests, server.connections, server.payloads = [], [], []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        stack.callback(server.shutdown)
        binaries = {"baseline": args.binary}
        if args.candidate is not None:
            binaries["candidate"] = args.candidate
        samples: dict[str, dict[int, dict[int, dict]]] = {
            label: {delay: {} for delay in delays} for label in binaries
        }
        for pair in range(args.pairs):
            for delay in delays if pair % 2 == 0 else reversed(delays):
                order = list(binaries.items())
                if pair % 2:
                    order.reverse()
                for label, binary in order:
                    try:
                        result = run_sample(
                            binary.absolute(), delay, server, args.cohort, tenant
                        )
                    except RuntimeError as error:
                        result = {"failure": str(error)}
                    except OSError as error:
                        result = {"failure": f"replay I/O errno {error.errno}"}
                    samples[label][delay][pair] = result
                    if not args.summary_only or "failure" in result:
                        print(
                            json.dumps(
                                {
                                    "pair": pair + 1,
                                    "artifact": label,
                                    "delay_s": delay,
                                    **result,
                                }
                            ),
                            flush=True,
                        )
        for label, by_delay in samples.items():
            cohorts = {}
            for delay, by_pair in by_delay.items():
                passed = [row for row in by_pair.values() if "failure" not in row]
                cohorts[delay] = {
                    "failures": args.pairs - len(passed),
                    "timings": {
                        metric: distribution(
                            [row[metric] for row in passed if row[metric] is not None]
                        )
                        for metric in METRICS
                    },
                    "counts": {
                        key: sum(row[key] for row in passed)
                        for key in (
                            "keys",
                            "proxy_hosts",
                            "provider_requests",
                            "identity_classifier_requests",
                            "private_profile_matches",
                        )
                    },
                    "max_postpaint_key_ms": max(
                        (row["max_postpaint_key_ms"] for row in passed), default=None
                    ),
                    "identity_timings_ms": {
                        phase: distribution(
                            [
                                event["elapsedMs"]
                                for row in passed
                                for event in row["identity_timings"]
                                if event["type"] == phase
                            ]
                        )
                        for phase in ("xcsh_identity_classifier", "xcsh_identity_read")
                    },
                    "bytes": {
                        key: distribution([row[key] for row in passed if key in row])
                        for key in (
                            "prompt_bytes",
                            "project_guidance_bytes",
                            "tool_bytes",
                            "history_bytes",
                            "tool_result_bytes",
                            "wire_bytes",
                            "turn_wire_bytes",
                            "turn_prompt_bytes",
                            "turn_tool_bytes",
                            "turn_project_guidance_bytes",
                            "turn_history_bytes",
                            "turn_tool_result_bytes",
                            "estimated_turn_wire_tokens",
                        )
                    },
                    "first_request_tool_sizes": passed[0].get("tools", {})
                    if passed
                    else {},
                }
            paired = [
                by_delay[COLLECTOR_DELAY][pair]["editable_ms"]
                - by_delay[0][pair]["editable_ms"]
                for pair in range(args.pairs)
                if 0 in by_delay
                and COLLECTOR_DELAY in by_delay
                and all(
                    "editable_ms" in by_delay[delay][pair]
                    for delay in (0, COLLECTOR_DELAY)
                )
            ]
            print(
                json.dumps(
                    {
                        "artifact": label,
                        "cohort": args.cohort,
                        "delays": cohorts,
                        "paired_collector_delay_ms": distribution(paired),
                    }
                ),
                flush=True,
            )
        if any(
            "failure" in row
            for by_delay in samples.values()
            for by_pair in by_delay.values()
            for row in by_pair.values()
        ):
            sys.exit(1)


if __name__ == "__main__":
    main()
