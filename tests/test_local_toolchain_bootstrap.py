# ruff: noqa: PT009 - these tests use the repository's standard-library unittest harness.
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class LocalBootstrapTests(unittest.TestCase):
    def test_cached_selection_bootstraps_without_ci_version_environment(self):
        selection = {
            "schemaVersion": 1,
            "bun": "1.4.5",
            "node": "26.14.0",
            "rust": "1.100.1",
            "zig": "0.17.1",
            "assets": {
                "bun": {
                    "fixture": {
                        "url": "https://example.invalid/bun.zip",
                        "sha256": "a" * 64,
                    }
                },
                "zig": {
                    "fixture": {
                        "url": "https://example.invalid/zig.tar.xz",
                        "sha256": "b" * 64,
                    }
                },
            },
        }
        selection["identity"] = hashlib.sha256(
            json.dumps(selection, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()
        with tempfile.TemporaryDirectory(prefix="xcsh-bootstrap-test-") as temporary:
            root = Path(temporary)
            (root / "package.json").write_text("{}")
            (root / "bun.lock").write_text("{}")
            manifest = root / "selection.json"
            manifest.write_text(json.dumps(selection))
            tools = root / "tools"
            tools.mkdir()
            for name, script in {
                "bun": '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.5; fi\n',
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
            env["XCSH_TOOLCHAIN_SELECTION"] = str(manifest)
            result = subprocess.run(  # noqa: S603 - fixed bootstrap and task-owned executable fixtures.
                ["bash", str(ROOT / "scripts/ci-bun-install.sh"), str(root)],  # noqa: S607 - selects the test-controlled shell from PATH.
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
