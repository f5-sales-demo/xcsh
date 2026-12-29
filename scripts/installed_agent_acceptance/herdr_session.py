"""Manage the private Ubuntu Herdr session for source acceptance."""

from __future__ import annotations

import fcntl
import json
import os
import pathlib
import pty
import re
import select
import shlex
import shutil
import signal
import struct
import subprocess
import sys
import termios
import time
from contextlib import suppress
from http import HTTPStatus
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Callable

from .common import Json, fail, write_json

ROOT = pathlib.Path(__file__).resolve().parents[2]


def herdr_binary() -> str:
    """Resolve the authorized local Herdr executable without invoking a shell."""
    binary = shutil.which("herdr")
    if binary is None:
        fail("Herdr is required on the Ubuntu workstation")
    return binary


def owned_processes(root: pathlib.Path) -> list[int]:
    """Identify only processes using this run's private Herdr configuration."""
    identities = {
        f"HERDR_CONFIG_PATH={root / 'herdr/herdr.toml'}".encode(),
        f"PI_CODING_AGENT_DIR={root / 'profile/config/agent'}".encode(),
    }
    workers = []
    for process in pathlib.Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            if process.stat().st_uid == os.getuid() and identities.intersection(
                (process / "environ").read_bytes().split(b"\0")
            ):
                workers.append(int(process.name))
        except OSError:
            pass
    return workers


def create_loopback_certificate(root: pathlib.Path) -> None:
    """Create the certificate used by the local tenant fixture."""
    tls = root / "tls"
    tls.mkdir()
    openssl = shutil.which("openssl")
    if openssl is None:
        fail("OpenSSL is required for the loopback certificate")
    subprocess.run(  # noqa: S603 - resolved executable, synthetic localhost certificate
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(tls / "key.pem"),
            "-out",
            str(tls / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )


def prepare_session(
    root: pathlib.Path,
    theme: str,
    symbols: str,
    driver: str,
    driver_args: tuple[str, ...],
) -> dict[str, str]:
    """Write the task-owned Herdr configuration and startup command."""
    create_loopback_certificate(root)
    home = root / "herdr"
    home.mkdir()
    runtime = home / "runtime"
    runtime.mkdir(mode=0o700)
    config = home / "herdr.toml"
    config.write_text(
        'onboarding = false\n[terminal]\ndefault_shell = "/bin/bash"\nshell_mode = "non_login"\n'
    )
    write_json(
        root / "appearance.json",
        {"theme": {"forceSlot": theme}, "symbolPreset": symbols},
    )
    name = root.name
    command = shlex.join(
        [
            sys.executable,
            "-B",
            "-m",
            driver,
            "--inside",
            str(root),
            *driver_args,
        ]
    )
    marker = shlex.quote(str(home / "started"))
    (home / ".bashrc").write_text(
        'if [ "'
        "$"
        '{HERDR_ENV:-}" = 1 ] && mkdir '
        + marker
        + " 2>/dev/null; then\n"
        + command
        + "\nherdr session stop "
        + shlex.quote(name)
        + "\nfi\n"
    )
    return {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "SHELL": "/bin/bash",
        "HERDR_CONFIG_PATH": str(config),
        "XDG_RUNTIME_DIR": str(runtime),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_STATE_HOME": str(home / "state"),
        "XDG_DATA_HOME": str(home / "data"),
    }


def stop_owned_processes(root: pathlib.Path) -> None:
    """Wait for shutdown and terminate only processes bound to this fixture."""
    deadline = time.monotonic() + 10
    while owned_processes(root) and time.monotonic() < deadline:
        time.sleep(0.1)
    for pid in owned_processes(root):
        with suppress(ProcessLookupError):
            os.kill(pid, signal.SIGTERM)
    deadline = time.monotonic() + 15
    while owned_processes(root) and time.monotonic() < deadline:
        time.sleep(0.1)
    if owned_processes(root):
        fail("Private Herdr session is still active")
    time.sleep(0.2)


def run_session(
    root: pathlib.Path,
    columns: int,
    rows: int,
    theme: str,
    symbols: str,
    driver: str,
    driver_args: tuple[str, ...] = (),
) -> Json:
    """Start a private Herdr session with a controlling terminal and read its receipt."""
    setsid = shutil.which("setsid")
    if setsid is None:
        fail("setsid is required for the private Herdr terminal")
    command = [setsid, "--ctty", herdr_binary(), "--session", root.name]
    env = prepare_session(root, theme, symbols, driver, driver_args)
    master, slave = pty.openpty()
    try:
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        with subprocess.Popen(  # noqa: S603 - resolved executables and owned session
            command, cwd=ROOT, env=env, stdin=slave, stdout=slave, stderr=slave
        ) as process:
            os.close(slave)
            slave = -1
            try:
                deadline = time.monotonic() + 480
                while process.poll() is None and time.monotonic() < deadline:
                    if select.select([master], [], [], 0.2)[0]:
                        try:
                            os.read(master, 65536)
                        except OSError:
                            break
            finally:
                if process.poll() is None:
                    with suppress(ProcessLookupError):
                        process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
    finally:
        os.close(master)
        if slave >= 0:
            os.close(slave)
        stop_owned_processes(root)
    result = root / "result.json"
    return (
        json.loads(result.read_text())
        if result.is_file()
        else {"error": "Managed pane produced no receipt"}
    )


ANSI = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)")


def herdr(*args: str) -> str:
    """Call the Herdr server inherited by this managed pane."""
    result = subprocess.run(  # noqa: S603 - resolved executable and exact local pane arguments
        [herdr_binary(), *args], capture_output=True, text=True, timeout=10, check=False
    )
    if result.returncode:
        fail(f"Herdr {' '.join(args[:2])}: {result.stderr.strip()}")
    return result.stdout


class Pane:
    """Observe stable visible frames and submit logical keys to one pane."""

    def __init__(self, pane: str) -> None:
        """Bind observations to the returned pane identifier."""
        self.pane = pane
        self.screen = ""
        self.frames: dict[str, str] = {}

    def read(self) -> str:
        """Read the current viewport, stripping styling for text assertions."""
        self.screen = ANSI.sub(
            "",
            herdr("pane", "read", self.pane, "--source", "visible", "--ansi", "--raw"),
        )
        return self.screen

    def wait(
        self,
        label: str,
        predicate: Callable[[str], bool],
        *,
        before: str | None = None,
        timeout: float = 25,
    ) -> str:
        """Observe a stable frame newer than the frame before the last input."""
        deadline = time.monotonic() + timeout
        previous = None
        while time.monotonic() < deadline:
            view = self.read()
            if view != before and predicate(view):
                if previous == view:
                    self.frames[label] = view
                    return view
                previous = view
            time.sleep(0.11)
        raise TimeoutError(label)

    @staticmethod
    def visible_text(view: str) -> str:
        """Keep wrapped labels readable across frame borders."""
        return " ".join(" ".join(row.strip(" │|") for row in view.splitlines()).split())

    def see(
        self,
        label: str,
        *values: str,
        absent: tuple[str, ...] = (),
        before: str | None = None,
    ) -> str:
        """Wait for the requested labels and for stale labels to disappear."""

        def matches(view: str) -> bool:
            text = self.visible_text(view)
            return all(item in text for item in values) and all(
                item not in text for item in absent
            )

        return self.wait(label, matches, before=before)

    def keys(self, *keys: str) -> str:
        """Send logical keys and return the pre-input viewport."""
        previous = self.read()
        for key in keys:
            herdr("pane", "send-keys", self.pane, key)
        return previous

    def text(self, value: str) -> None:
        """Paste text without interpreting shell or terminal control sequences."""
        herdr("pane", "send-text", self.pane, value)

    def submit(self, value: str) -> str:
        """Paste and submit one command or prompt."""
        before = self.read()
        self.text(value)
        if value.startswith("/context activate "):
            command, selector = value.rsplit(" ", 1)
            self.see(
                "profile selector in the editor",
                command,
                selector.split("@", 1)[0] + "@",
                before=before,
            )
        else:
            self.see(f"input ready for {value[:24]}", value[:24], before=before)
        herdr("pane", "send-keys", self.pane, "enter")
        return before


def source_pane(label: str) -> tuple[Pane, str]:
    """Open a source tab within this test's managed Herdr session."""
    if os.environ.get("HERDR_ENV") != "1":
        fail("Run the driver in a managed Herdr pane")
    herdr("status", "server", "--json")
    current = json.loads(herdr("pane", "current", "--current"))["result"]["pane"]
    created = json.loads(
        herdr(
            "tab",
            "create",
            "--workspace",
            current["workspace_id"],
            "--cwd",
            str(ROOT),
            "--label",
            label,
            "--focus",
        )
    )["result"]
    return Pane(created["root_pane"]["pane_id"]), created["tab"]["tab_id"]


def start_source(
    pane: Pane,
    project: pathlib.Path,
    env: dict[str, str],
    args: list[str],
    *,
    wait_for_editor: bool = True,
) -> None:
    """Launch the source CLI with the fixture's isolated environment."""
    command = shlex.join(
        [
            "env",
            "-i",
            *(f"{key}={value}" for key, value in env.items()),
            "bun",
            "run",
            "dev",
            "--cd",
            str(project),
            *args[1:],
        ]
    )
    herdr("pane", "run", pane.pane, command)
    if wait_for_editor:
        pane.wait("editor", lambda view: "idle" in pane.visible_text(view), timeout=60)


def activate_fixture(
    pane: Pane, selector: str, requests: list[Json], endpoint: str = "context-a"
) -> None:
    """Require the authenticated profile request and a fresh editor state."""
    activation = f"/context activate {selector}"
    try:
        pane.submit(activation)
    except TimeoutError:
        pane.keys("ctrl+u")
        pane.submit(activation)
    pane.wait(
        "authenticated profile",
        lambda _: any(
            event["endpoint"] == endpoint
            and event["status"] == HTTPStatus.OK
            and event["credentialMatches"]
            for event in requests
        ),
    )
    pane.see("activated profile in the editor", "127:default")
    before = pane.submit("/context status")
    pane.see(
        "context status", "F5 XC status", "Connected", "Saved profile", before=before
    )
    before = pane.keys("esc")
    pane.see("connected editor", absent=("F5 XC status",), before=before)
