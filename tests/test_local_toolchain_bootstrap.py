# ruff: noqa: PT009 - these tests use the repository's standard-library unittest harness.
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class LocalBootstrapTests(unittest.TestCase):
    def test_project_version_bootstraps_without_ci_version_environment(self):
        version = "1.5.0"
        with tempfile.TemporaryDirectory(prefix="xcsh-bootstrap-test-") as temporary:
            root = Path(temporary)
            (root / "package.json").write_text(
                json.dumps({"packageManager": f"bun@{version}"})
            )
            (root / "bun.lock").write_text("{}")
            tools = root / "tools"
            tools.mkdir()
            for name, script in {
                "bun": f'#!/bin/sh\nif [ "$1" = --version ]; then echo {version}; fi\n',
                "git": '#!/bin/sh\nif [ "$3" = hash-object ]; then echo fixture; fi\n',
            }.items():
                executable = tools / name
                executable.write_text(script)
                executable.chmod(0o755)
            env = {
                key: value
                for key, value in os.environ.items()
                if key not in ["BUN_VERSION", "XCSH_EXPECTED_BUN_VERSION"]
            }
            env["PATH"] = str(tools) + os.pathsep + env["PATH"]
            result = subprocess.run(  # noqa: S603 - fixed bootstrap and task-owned executable fixtures.
                ["bash", str(ROOT / "scripts/ci-bun-install.sh"), str(root)],  # noqa: S607 - selects the test-controlled shell from PATH.
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            result = subprocess.run(  # noqa: S603 - fixed bootstrap and test-controlled commands.
                ["bash", str(ROOT / "scripts/ci-bun-install.sh"), str(root)],  # noqa: S607 - test-controlled PATH.
                env={**env, "BUN_VERSION": "1.4.5"},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("differs from package.json", result.stderr)


if __name__ == "__main__":
    unittest.main()
