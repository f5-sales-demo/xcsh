# ruff: noqa: PT009, PT027 - standard-library unittest fixtures.
import importlib.util
import os
import platform
import shutil
import subprocess
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "scripts/cleanup_selected_toolchains.py"
SPEC = importlib.util.spec_from_file_location("cleanup_selected", SOURCE)
if SPEC is None or SPEC.loader is None:
    IMPORT_ERROR = "Could not load the selected-tool cleanup module"
    raise ImportError(IMPORT_ERROR)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


@unittest.skipUnless(platform.system() == "Linux", "Linux process ownership contract")
class SelectedToolCleanupTests(unittest.TestCase):
    @contextmanager
    def reader(self, tracking):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            root = Path(temporary) / "xcsh-tool-installations"
            root.mkdir()
            binary = root / "bun"
            shutil.copy2("/bin/sleep", binary)
            child = subprocess.Popen(  # noqa: S603 - executes a task-owned copy of /bin/sleep.
                [str(binary), "60"],
                env={"RUNNER_TRACKING_ID": tracking},
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            try:
                deadline = time.monotonic() + 2
                while Path(f"/proc/{child.pid}/exe").resolve() != binary:
                    if child.poll() is not None or time.monotonic() >= deadline:
                        self.fail("Selected-tool reader did not start")
                    time.sleep(0.01)
                yield temporary, root, child
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=3)

    def test_owned_job_readers_stop_before_tools_are_removed(self):
        with self.reader("owned-reader") as (temporary, root, child):
            with patch.dict(
                os.environ,
                {
                    "RUNNER_TEMP": temporary,
                    "CI": "true",
                    "RUNNER_TRACKING_ID": "owned-reader",
                },
                clear=True,
            ):
                MODULE.main()
            self.assertFalse(root.exists())
            self.assertIsNotNone(child.poll())

    def test_unrelated_reader_remains_alive_and_tools_remain(self):
        with self.reader("other-reader") as (temporary, root, child):
            with (
                patch.dict(
                    os.environ,
                    {
                        "RUNNER_TEMP": temporary,
                        "CI": "true",
                        "RUNNER_TRACKING_ID": "owned-reader",
                    },
                    clear=True,
                ),
                self.assertRaisesRegex(RuntimeError, "active reader"),
            ):
                MODULE.main()
            self.assertTrue(root.exists())
            self.assertIsNone(child.poll())

    def test_missing_or_non_ci_ownership_never_terminates_a_reader(self):
        for environment in (
            {"CI": "true"},
            {"CI": "false", "RUNNER_TRACKING_ID": "owned-reader"},
        ):
            with (
                self.subTest(environment=environment),
                self.reader("owned-reader") as (temporary, root, child),
            ):
                with (
                    patch.dict(
                        os.environ,
                        {"RUNNER_TEMP": temporary, **environment},
                        clear=True,
                    ),
                    self.assertRaisesRegex(RuntimeError, "active reader"),
                ):
                    MODULE.main()
                self.assertTrue(root.exists())
                self.assertIsNone(child.poll())

    def test_cleanup_never_stops_its_caller(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            root = Path(temporary) / "xcsh-tool-installations"
            root.mkdir()
            with (
                patch.dict(
                    os.environ,
                    {
                        "RUNNER_TEMP": temporary,
                        "CI": "true",
                        "RUNNER_TRACKING_ID": "owned-reader",
                    },
                    clear=True,
                ),
                patch.object(MODULE, "linux_readers", return_value={os.getpid()}),
                self.assertRaisesRegex(RuntimeError, "cleanup caller"),
            ):
                MODULE.main()
            self.assertTrue(root.exists())

    def test_symlink_boundary_keeps_the_referenced_directory(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            parent = Path(temporary)
            outside = parent / "outside"
            outside.mkdir()
            evidence = outside / "retained.txt"
            evidence.write_text("preserved")
            (parent / "xcsh-tool-installations").symlink_to(
                outside, target_is_directory=True
            )
            with (
                patch.dict(os.environ, {"RUNNER_TEMP": temporary}, clear=True),
                self.assertRaisesRegex(RuntimeError, "outside"),
            ):
                MODULE.main()
            self.assertEqual(evidence.read_text(), "preserved")


if __name__ == "__main__":
    unittest.main()
