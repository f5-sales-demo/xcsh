"""Tracked ignore contract for source documentation assets and release preflight."""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class DocumentationGeneratedIgnoreTest(unittest.TestCase):
    def test_fresh_checkout_ignores_generated_corpora_but_not_other_untracked_files(
        self,
    ) -> None:
        git = shutil.which("git")
        assert git is not None
        with tempfile.TemporaryDirectory(
            prefix="xcsh-documentation-ignore-"
        ) as scratch:
            repo = Path(scratch)
            environment = os.environ.copy()
            environment["GIT_CONFIG_NOSYSTEM"] = "1"
            environment["GIT_CONFIG_GLOBAL"] = os.devnull
            environment.pop("GIT_DIR", None)
            environment.pop("GIT_WORK_TREE", None)
            # The executable is resolved and every argument is fixed or created by this fixture.
            subprocess.run(  # noqa: S603
                [git, "init", "--quiet"], cwd=repo, env=environment, check=True
            )
            subprocess.run(  # noqa: S603
                [git, "config", "core.excludesfile", os.devnull],
                cwd=repo,
                env=environment,
                check=True,
            )
            for relative in (
                Path(".gitignore"),
                Path("packages/coding-agent/.gitignore"),
            ):
                destination = repo / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes((ROOT / relative).read_bytes())
            generated = Path(
                "packages/coding-agent/src/internal-urls/.documentation-generated/proof.txt"
            )
            (repo / generated).parent.mkdir(parents=True)
            (repo / generated).write_text("generated test artifact\n", encoding="utf-8")
            (repo / "other-untracked.txt").write_text(
                "must remain visible\n", encoding="utf-8"
            )

            ignored = subprocess.run(  # noqa: S603
                [git, "check-ignore", "-v", "--", str(generated)],
                cwd=repo,
                env=environment,
                capture_output=True,
                text=True,
                check=False,
            )
            assert ignored.returncode == 0, ignored.stdout + ignored.stderr
            assert "packages/coding-agent/.gitignore:" in ignored.stdout
            status = subprocess.run(  # noqa: S603
                [git, "status", "--porcelain", "--untracked-files=all"],
                cwd=repo,
                env=environment,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            assert ".documentation-generated" not in status
            assert "?? other-untracked.txt" in status


if __name__ == "__main__":
    unittest.main()
