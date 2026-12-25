"""Replay launch-time typing and a first local model request in a disposable PTY."""

import argparse
import collections
import contextlib
import fcntl
import hashlib
import http.server
import json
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
from pathlib import Path

REPLAY_TIMEOUT = 30
LAUNCH_KEYS = 3
FIRST_KEY_SECONDS = 0.05
KEY_INTERVAL = 0.1
SUBMIT_AFTER = 3.5

KEYS = "zqjkvwbfhy"
MODELS = ("gpt-6.2-luna", "gpt-6.2-terra", "gpt-6.2-sol")
SYNTHETIC_PROFILE_VALUE = "STARTUP_PRIVATE_PROFILE_FIXTURE"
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
    payloads: list[dict[str, int]]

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

    def do_POST(self) -> None:  # pylint: disable=invalid-name
        """Stream a synthetic assistant response."""
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        body = json.loads(raw)
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        self.server.requests.append(time.monotonic())
        messages = body.get("messages", [])
        prompt = [
            msg["content"] for msg in messages if msg["role"] in {"system", "developer"}
        ]
        conversation = [
            msg for msg in messages if msg["role"] not in {"system", "developer"}
        ]

        def size(value: object) -> int:
            return len(json.dumps(value, separators=(",", ":")).encode())

        self.server.payloads.append(
            {
                "prompt_bytes": size(prompt),
                "tool_bytes": size(body.get("tools", [])),
                "message_bytes": size(conversation),
                "private_profile_matches": raw.count(SYNTHETIC_PROFILE_VALUE.encode()),
                "identity_classifier": int(
                    b"Classify one question about the current xcsh" in raw
                ),
            }
        )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [
            ({"role": "assistant", "content": "REPLAY_DONE"}, None),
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


def fixture_environment(root: Path, delay: int, port: int) -> dict[str, str]:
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
    (root / "tsconfig.json").write_text("{}")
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


def replay(binary: Path, delay: int, root: Path, server: FixtureServer) -> dict:
    """Run one isolated launch with a controlled collector delay."""
    env = fixture_environment(root, delay, server.server_port)
    server.requests.clear()
    server.connections.clear()
    server.payloads.clear()
    command = [str(binary), "--no-session", "--extension", str(root / "collector.ts")]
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
            cwd=root,
            env=env,
            stdin=slave,
            stdout=slave,
            stderr=slave,
            start_new_session=True,
        )
        os.close(slave)
        slave = None
        result = measure(proc, master, start, server)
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


def measure(
    proc: subprocess.Popen,
    master: int,
    start: float,
    server: FixtureServer,
) -> dict:
    """Measure rendered input, first request and first returned content."""
    raw = b""
    sent: list[float] = []
    rendered: list[float] = []
    submitted = None
    next_probe = start + FIRST_KEY_SECONDS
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
        if (
            len(rendered) == len(KEYS)
            and submitted is None
            and now - start > SUBMIT_AFTER
        ):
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
            if submitted and server.requests and b"REPLAY_DONE" in plain:
                break
    else:
        message = (
            f"replay timed out, keys sent={len(sent)}, drawn={len(rendered)}, "
            f"first requests={len(server.requests)}"
        )
        raise RuntimeError(message)

    def ms(seconds: float) -> float:
        return round(1000 * seconds, 1)

    return {
        "editable_ms": ms(rendered[2] - start),
        "max_postpaint_key_ms": max(
            ms(a - b) for a, b in zip(rendered[3:], sent[3:], strict=True)
        ),
        "first_request_ms": ms(server.requests[0] - submitted),
        "first_turn_ms": ms(time.monotonic() - submitted),
        "keys": len(rendered),
        "proxy_hosts": len(set(server.connections)),
        "provider_requests": len(server.requests),
        "identity_classifier_requests": sum(
            p["identity_classifier"] for p in server.payloads
        ),
        **{
            key: value
            for key, value in server.payloads[0].items()
            if key != "identity_classifier"
        },
    }


def main() -> None:
    """Print one sanitized JSON record per launch and the paired timing summary."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--pairs", type=int, default=5)
    args = parser.parse_args()
    with FixtureServer(("127.0.0.1", 0), Fixture) as server:
        server.requests, server.connections, server.payloads = [], [], []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        timings: dict[int, list[float]] = {0: [], 3: []}
        for pair in range(args.pairs):
            for delay in (0, 3) if pair % 2 == 0 else (3, 0):
                with tempfile.TemporaryDirectory(prefix="xcsh-startup-") as scratch:
                    result = replay(args.binary.resolve(), delay, Path(scratch), server)
                    timings[delay].append(result["editable_ms"])
                    print(
                        json.dumps({"pair": pair + 1, "delay_s": delay, **result}),
                        flush=True,
                    )
        print(
            json.dumps(
                {
                    "median_editable_ms": {
                        k: statistics.median(v) for k, v in timings.items()
                    },
                    "median_paired_delta_ms": statistics.median(
                        b - a for a, b in zip(timings[0], timings[3], strict=True)
                    ),
                }
            )
        )
        server.shutdown()


if __name__ == "__main__":
    main()
