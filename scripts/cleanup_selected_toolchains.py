#!/usr/bin/env python3
"""Release only this job's disposable selected-tool installations."""

import os
import platform
import select
import shutil
import signal
import subprocess
import time
from contextlib import suppress
from pathlib import Path


def linux_readers(root: Path) -> set[int]:
    """Find processes still executing this task's installed binaries."""
    readers = set()
    for process in Path("/proc").iterdir():
        if not process.name.isdigit():
            continue
        try:
            executable = (process / "exe").resolve(strict=True)
        except (OSError, RuntimeError):
            continue
        if executable.is_relative_to(root):
            readers.add(int(process.name))
    return readers


def ancestor_pids() -> set[int]:
    """Never signal the cleanup process or any of its callers."""
    ancestors = set()
    pid = os.getpid()
    while pid > 1 and pid not in ancestors:
        ancestors.add(pid)
        stat = Path(f"/proc/{pid}/stat").read_text()
        pid = int(stat.rpartition(")")[2].split()[1])
    ancestors.add(pid)
    return ancestors


def wait_for_readers(handles: list[int], seconds: float) -> list[int]:
    """Wait for stable pidfds without depending on reused process identifiers."""
    pending = list(handles)
    deadline = time.monotonic() + seconds
    while pending and time.monotonic() < deadline:
        ready, _, _ = select.select(
            pending, [], [], max(0, deadline - time.monotonic())
        )
        pending = [handle for handle in pending if handle not in ready]
    return pending


def stop_job_readers(root: Path, readers: set[int], tracking: str) -> None:
    """Stop only selected-tool readers carrying this GitHub job's tracking marker."""
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        msg = "Cannot verify stable selected-tool reader identity"
        raise RuntimeError(msg)
    ancestors = ancestor_pids()
    handles = []
    marker = ("RUNNER_TRACKING_ID=" + tracking).encode()
    try:
        for pid in sorted(readers):
            if pid in ancestors:
                msg = "Selected tool active reader is a cleanup caller"
                raise RuntimeError(msg)
            try:
                handle = os.pidfd_open(pid)
            except ProcessLookupError:
                continue
            handles.append(handle)
            process = Path("/proc") / str(pid)
            try:
                executable = (process / "exe").resolve(strict=True)
                environment = (process / "environ").read_bytes().split(b"\0")
            except (FileNotFoundError, ProcessLookupError):
                handles.remove(handle)
                os.close(handle)
                continue
            if not executable.is_relative_to(root) or marker not in environment:
                raise RuntimeError(
                    "Selected tool still has an active reader: PID " + str(pid)
                )
        for handle in handles:
            with suppress(ProcessLookupError):
                signal.pidfd_send_signal(handle, signal.SIGTERM)
        pending = wait_for_readers(handles, 3)
        for handle in pending:
            with suppress(ProcessLookupError):
                signal.pidfd_send_signal(handle, signal.SIGKILL)
        if wait_for_readers(pending, 3):
            msg = "Selected job-owned readers did not stop"
            raise RuntimeError(msg)
    finally:
        for handle in handles:
            os.close(handle)


def release_linux_readers(root: Path) -> None:
    """Keep the reader guard; release proven job children before deleting tools."""
    for _ in range(2):
        readers = linux_readers(root)
        if not readers:
            return
        tracking = os.environ.get("RUNNER_TRACKING_ID")
        if os.environ.get("CI", "").lower() not in ("true", "1") or not tracking:
            raise RuntimeError(
                "Selected tool still has an active reader: PID " + str(min(readers))
            )
        stop_job_readers(root, readers, tracking)
    if linux_readers(root):
        msg = "Selected tools still have active readers"
        raise RuntimeError(msg)


def main() -> None:
    """Run the toolchain command using its explicit task boundaries."""
    temporary = os.environ.get("RUNNER_TEMP")
    if not temporary:
        msg = "RUNNER_TEMP is required for bounded tool cleanup"
        raise RuntimeError(msg)
    parent = Path(temporary).resolve()
    root = parent / "xcsh-tool-installations"
    if not root.exists():
        return
    if root.is_symlink() or root.resolve().parent != parent:
        msg = "Refusing cleanup outside the task-owned installation directory"
        raise RuntimeError(msg)
    if platform.system() == "Linux":
        release_linux_readers(root)
    elif platform.system() == "Darwin":
        result = subprocess.run(  # noqa: S603 - fixed lsof command and verified task boundary.
            [shutil.which("lsof") or "/usr/sbin/lsof", "-t", "+D", str(root)],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.stdout.strip():
            msg = "Selected tools still have active readers"
            raise RuntimeError(msg)
        if result.returncode not in (0, 1):
            msg = "Unable to verify selected-tool readers"
            raise RuntimeError(msg)
    shutil.rmtree(root)
    if root.exists():
        msg = "Selected tool cleanup did not complete"
        raise RuntimeError(msg)
    print("Released task-owned toolchain installations")


if __name__ == "__main__":
    main()
