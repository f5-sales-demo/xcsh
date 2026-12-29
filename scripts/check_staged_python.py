"""Validate the staged Python changes with the governed Super-Linter tools."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

# Super-Linter v9.0.0 (the digest pinned in docs-control's reusable workflow).
RUFF = "ruff==0.16.8"
MYPY = "mypy==2.3.1"


def main() -> int:
    """Check staged Python only, after the hook has checked worktree cleanliness."""
    staged = subprocess.check_output(
        [  # noqa: S607 - fixed Git inventory command.
            "git",
            "diff",
            "--cached",
            "--name-only",
            "--diff-filter=ACMR",
            "-z",
            "--",
            "*.py",
            "*.pyi",
        ],
    )
    paths = [f"./{os.fsdecode(path)}" for path in staged.split(b"\0") if path]
    if not paths:
        return 0
    if any(not Path(path).is_file() for path in paths):
        print(
            "ERROR: A staged Python file is missing from the worktree.", file=sys.stderr
        )
        return 1
    uv = shutil.which("uv")
    if not uv:
        print(
            "ERROR: uv is required to run the staged Ruff and mypy checks.",
            file=sys.stderr,
        )
        return 1
    commands = (
        (
            RUFF,
            "ruff",
            "check",
            "--config",
            ".ruff.toml",
            "--force-exclude",
            "--no-cache",
        ),
        (
            RUFF,
            "ruff",
            "format",
            "--check",
            "--config",
            ".ruff.toml",
            "--force-exclude",
            "--no-cache",
        ),
        (
            MYPY,
            "mypy",
            "--config-file",
            ".mypy.ini",
            "--no-incremental",
            "--cache-dir",
            os.devnull,
        ),
    )
    failed = False
    for package, tool, *args in commands:
        result = subprocess.run(  # noqa: S603
            [uv, "tool", "run", "--from", package, tool, *args, "--", *paths],
            check=False,
        )
        failed = failed or result.returncode != 0
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
