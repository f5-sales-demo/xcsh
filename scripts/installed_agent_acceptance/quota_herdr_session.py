"""Manage the private Ubuntu Herdr session for quota acceptance."""

from __future__ import annotations

import fcntl
import json
import os
import pathlib
import pty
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

from .common import Json, fail, write_json

ROOT = pathlib.Path(__file__).resolve().parents[2]
DRIVER_MODULE = "scripts.installed_agent_acceptance.quota_herdr"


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


def prepare_session(root: pathlib.Path, theme: str, symbols: str) -> dict[str, str]:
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
            DRIVER_MODULE,
            "--inside",
            str(root),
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
    root: pathlib.Path, columns: int, rows: int, theme: str, symbols: str
) -> Json:
    """Start a private Herdr session with a controlling terminal and read its receipt."""
    setsid = shutil.which("setsid")
    if setsid is None:
        fail("setsid is required for the private Herdr terminal")
    command = [setsid, "--ctty", herdr_binary(), "--session", root.name]
    env = prepare_session(root, theme, symbols)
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
