#!/usr/bin/env python3
"""Release only this job's disposable selected-tool installations."""

import ctypes
import errno
import os
import platform
import select
import shutil
import signal
import struct
import subprocess
import time
from contextlib import suppress
from pathlib import Path

AUDIT_TOKEN_WORDS = 8
DARWIN_READER_QUIESCENCE_SECONDS = 10.0


class DarwinProcesses:
    """Use macOS audit tokens so a reused PID can never receive a signal."""

    def __init__(self) -> None:
        """Bind the system process APIs without requesting debugging privileges."""
        self.lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        self.token_type = ctypes.c_uint32 * AUDIT_TOKEN_WORDS
        self.self_port = ctypes.c_uint32.in_dll(self.lib, "mach_task_self_").value
        self.lib.proc_pidpath_audittoken.argtypes = [
            ctypes.c_void_p,
            ctypes.c_void_p,
            ctypes.c_uint32,
        ]
        self.lib.proc_signal_with_audittoken.argtypes = [ctypes.c_void_p, ctypes.c_int]

    def missing(self, pid: int) -> bool:
        """Distinguish an exited process from unavailable identity permissions."""
        buffer = ctypes.create_string_buffer(4096)
        return (
            self.lib.proc_pidpath(pid, buffer, len(buffer)) <= 0
            and ctypes.get_errno() == errno.ESRCH
        )

    def token(self, pid: int) -> ctypes.Array:
        """Capture a process's kernel-issued PID and generation together."""
        port = ctypes.c_uint32(0)
        result = self.lib.task_name_for_pid(self.self_port, pid, ctypes.byref(port))
        if result:
            if self.missing(pid):
                raise ProcessLookupError(pid)
            msg = "Unable to verify selected-tool process identity"
            raise RuntimeError(msg)
        try:
            token = self.token_type(*([0] * AUDIT_TOKEN_WORDS))
            count = ctypes.c_uint32(AUDIT_TOKEN_WORDS)
            result = self.lib.task_info(port.value, 15, token, ctypes.byref(count))
            if result or count.value != AUDIT_TOKEN_WORDS or token[5] != pid:
                if self.missing(pid):
                    raise ProcessLookupError(pid)
                msg = "Unable to verify selected-tool audit token"
                raise RuntimeError(msg)
            return token
        finally:
            self.lib.mach_port_deallocate(self.self_port, port.value)

    def path(self, token: ctypes.Array) -> Path:
        """Check liveness against the captured generation, including during waits."""
        buffer = ctypes.create_string_buffer(4096)
        result = self.lib.proc_pidpath_audittoken(token, buffer, len(buffer))
        if result <= 0:
            error = ctypes.get_errno()
            msg = "Unable to verify selected-tool process path"
            raise OSError(error, msg)
        return Path(os.fsdecode(buffer.value))

    def environment(self, pid: int) -> list[bytes]:
        """Read only environment entries, excluding executable and argv strings."""
        mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2.
        size = ctypes.c_size_t(1024 * 1024)
        buffer = ctypes.create_string_buffer(size.value)
        if self.lib.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0):
            msg = "Unable to verify job ownership"
            raise OSError(ctypes.get_errno(), msg)
        raw = buffer.raw[: size.value]
        argc = struct.unpack_from("i", raw)[0]
        if not 0 < argc < len(raw):
            msg = "Invalid selected-tool argument count"
            raise RuntimeError(msg)
        offset = raw.index(b"\0", 4) + 1
        while offset < len(raw) and raw[offset] == 0:
            offset += 1
        for _ in range(argc):
            offset = raw.index(b"\0", offset) + 1
        return raw[offset:].split(b"\0")

    def send(self, token: ctypes.Array, signum: int) -> None:
        """The kernel verifies the generation atomically with delivering the signal."""
        result = self.lib.proc_signal_with_audittoken(token, signum)
        if result:
            error = result if result > 0 else ctypes.get_errno()
            msg = "Unable to signal selected-tool reader"
            raise OSError(error, msg)


def darwin_readers(root: Path) -> set[int]:
    """Inspect all open files and mapped binaries under the owned boundary."""
    result = subprocess.run(  # noqa: S603 - fixed lsof command and verified task boundary.
        [shutil.which("lsof") or "/usr/sbin/lsof", "-t", "+D", str(root)],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode not in (0, 1):
        msg = "Unable to verify selected-tool readers"
        raise RuntimeError(msg)
    return {int(pid) for pid in result.stdout.split()}


def darwin_ancestors() -> set[int]:
    """Protect the cleanup process and every caller, even when using selected tools."""
    result = subprocess.run(
        ["/bin/ps", "-A", "-o", "pid=", "-o", "ppid="],
        capture_output=True,
        text=True,
        check=True,
    )
    parents = {
        int(pid): int(parent)
        for pid, parent in (line.split() for line in result.stdout.splitlines())
    }
    pid = os.getpid()
    ancestors = set()
    while pid > 1 and pid not in ancestors:
        ancestors.add(pid)
        pid = parents[pid]
    ancestors.add(pid)
    return ancestors


def wait_darwin_readers(api: DarwinProcesses, tokens: list, seconds: float) -> list:
    """Wait a bounded interval for the captured generations to exit."""
    pending = list(tokens)
    deadline = time.monotonic() + seconds
    while pending:
        alive = []
        for token in pending:
            try:
                api.path(token)
                alive.append(token)
            except ProcessLookupError:
                pass
        pending = alive
        if not pending or time.monotonic() >= deadline:
            return pending
        time.sleep(0.05)
    return pending


def darwin_job_tokens(
    api: DarwinProcesses, readers: set[int], marker: bytes, ancestors: set[int]
) -> tuple[list, str | None]:
    """Verify all readers; an unmarked host reader must release files naturally."""
    tokens = []
    rejection = None
    for pid in sorted(readers):
        if pid in ancestors:
            msg = "Selected tool active reader is a cleanup caller"
            raise RuntimeError(msg)
        try:
            token = api.token(pid)
            executable = api.path(token)
            environment = api.environment(pid)
            identity_changed = bytes(api.token(pid)) != bytes(token)
            marker_present = marker in environment
            if identity_changed or not marker_present:
                # Never include environment values or argv in public CI logs.
                msg = (
                    f"Selected tool still has an active reader: PID {pid}; "
                    f"executable={executable.name}; "
                    f"marker_present={str(marker_present).lower()}; "
                    f"identity_changed={str(identity_changed).lower()}"
                )
                if identity_changed:
                    raise RuntimeError(msg)
                rejection = msg
                continue
            api.path(token)
            tokens.append(token)
        except ProcessLookupError:
            continue
    return tokens, rejection


def release_darwin_readers(root: Path) -> None:
    """Wait for host file readers, then stop only verified CI-job children."""
    deadline = time.monotonic() + DARWIN_READER_QUIESCENCE_SECONDS
    for _ in range(2):
        while True:
            readers = darwin_readers(root)
            if not readers:
                return
            tracking = os.environ.get("RUNNER_TRACKING_ID")
            if os.environ.get("CI", "").lower() not in ("true", "1") or not tracking:
                msg = "Selected tools still have active readers"
                raise RuntimeError(msg)
            api = DarwinProcesses()
            marker = ("RUNNER_TRACKING_ID=" + tracking).encode()
            tokens, rejection = darwin_job_tokens(
                api, readers, marker, darwin_ancestors()
            )
            if rejection is None:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError(rejection)
            # Spotlight can close a tool file while its worker stays alive.
            # Recheck open files, never signal an unmarked host process.
            time.sleep(0.05)
        for token in tokens:
            with suppress(ProcessLookupError):
                api.send(token, signal.SIGTERM)
        pending = wait_darwin_readers(api, tokens, 3)
        for token in pending:
            with suppress(ProcessLookupError):
                api.send(token, signal.SIGKILL)
        if wait_darwin_readers(api, pending, 3):
            msg = "Selected job-owned readers did not stop"
            raise RuntimeError(msg)
    if darwin_readers(root):
        msg = "Selected tools still have active readers"
        raise RuntimeError(msg)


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
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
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
    # Keep Spotlight from indexing disposable binaries before reader-guarded removal.
    root = parent / "xcsh-tool-installations.noindex"
    if not root.exists():
        return
    if root.is_symlink() or root.resolve().parent != parent:
        msg = "Refusing cleanup outside the task-owned installation directory"
        raise RuntimeError(msg)
    if platform.system() == "Linux":
        release_linux_readers(root)
    elif platform.system() == "Darwin":
        release_darwin_readers(root)
    shutil.rmtree(root)
    if root.exists():
        msg = "Selected tool cleanup did not complete"
        raise RuntimeError(msg)
    print("Released task-owned toolchain installations")


if __name__ == "__main__":
    main()
