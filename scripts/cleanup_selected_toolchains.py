#!/usr/bin/env python3
"""Release only this job's disposable selected-tool installations."""

import os
import platform
import shutil
import subprocess
from pathlib import Path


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
        for process in Path("/proc").iterdir():
            if not process.name.isdigit():
                continue
            try:
                executable = (process / "exe").resolve(strict=True)
            except (OSError, RuntimeError):
                continue
            if executable.is_relative_to(root):
                raise RuntimeError(
                    "Selected tool still has an active reader: PID " + process.name
                )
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
