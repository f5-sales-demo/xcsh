# ruff: noqa: PT009, PT027 - standard-library unittest fixtures.
import importlib.util
import os
import platform
import select
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "scripts/cleanup_selected_toolchains.py"
SPEC = importlib.util.spec_from_file_location("cleanup_selected", SOURCE)
if SPEC is None or SPEC.loader is None:
    IMPORT_ERROR = "Could not load the selected-tool cleanup module"
    raise ImportError(IMPORT_ERROR)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


@unittest.skipUnless(
    platform.system() in ("Linux", "Darwin"), "Native process ownership contract"
)
class SelectedToolCleanupTests(unittest.TestCase):
    def setUp(self):
        quiescence = patch.object(MODULE, "DARWIN_READER_QUIESCENCE_SECONDS", 0.5)
        quiescence.start()
        self.addCleanup(quiescence.stop)

    @contextmanager
    def reader(self, tracking, *, bun=False, release_after=None):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            root = Path(temporary) / "xcsh-tool-installations.noindex"
            root.mkdir()
            binary = root / "bun"
            if platform.system() == "Darwin":
                binary.write_text("selected tool fixture")
                if bun:
                    command = [
                        shutil.which("bun") or "bun",
                        "-e",
                        (
                            "process.title='xcsh'; "
                            "require('node:fs').openSync(process.argv[1], 'r'); "
                            "console.log('ready'); setInterval(() => {}, 1000)"
                        ),
                        str(binary),
                    ]
                else:
                    command = [
                        sys.executable,
                        "-c",
                        (
                            "import sys,time; f=open(sys.argv[1]); print('ready',flush=True); "
                            + (
                                f"time.sleep({release_after!r}); f.close(); "
                                if release_after is not None
                                else ""
                            )
                            + "time.sleep(60)"
                        ),
                        str(binary),
                        "RUNNER_TRACKING_ID=owned-reader",
                    ]
            else:
                shutil.copy2("/bin/sleep", binary)
                command = [str(binary), "60"]
            child = subprocess.Popen(  # noqa: S603 - executes a fixed task-owned fixture.
                command,
                env={"RUNNER_TRACKING_ID": tracking},
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            )
            try:
                if platform.system() == "Darwin":
                    self.assertIsNotNone(child.stdout)
                    assert child.stdout is not None
                    self.assertTrue(select.select([child.stdout], [], [], 3)[0])
                    self.assertEqual(child.stdout.readline(), b"ready\n")
                else:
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
                if child.stdout is not None:
                    child.stdout.close()

    @unittest.skipUnless(platform.system() == "Darwin", "macOS host file readers")
    def test_unrelated_reader_can_release_files_without_being_stopped(self):
        with self.reader("other-reader", release_after=0.2) as (temporary, root, child):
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
            self.assertIsNone(child.poll())

    @unittest.skipUnless(platform.system() == "Darwin", "macOS host file readers")
    def test_unrelated_timeout_does_not_stop_other_owned_readers(self):
        with ExitStack() as stack:
            temporary, root, owned = stack.enter_context(self.reader("owned-reader"))
            _, _, unrelated = stack.enter_context(self.reader("other-reader"))
            stack.enter_context(
                patch.object(
                    MODULE, "darwin_readers", return_value={owned.pid, unrelated.pid}
                )
            )
            stack.enter_context(
                patch.dict(
                    os.environ,
                    {
                        "RUNNER_TEMP": temporary,
                        "CI": "true",
                        "RUNNER_TRACKING_ID": "owned-reader",
                    },
                    clear=True,
                )
            )
            with self.assertRaisesRegex(RuntimeError, "marker_present=false"):
                MODULE.main()
            self.assertTrue(root.exists())
            self.assertIsNone(owned.poll())
            self.assertIsNone(unrelated.poll())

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

    @unittest.skipUnless(
        platform.system() == "Darwin" and shutil.which("bun"),
        "real Bun reader on macOS",
    )
    def test_real_bun_reader_uses_kernel_ownership_after_title_change(self):
        for tracking in ("owned-reader", "other-reader"):
            with (
                self.subTest(tracking=tracking),
                self.reader(tracking, bun=True) as (temporary, root, child),
                patch.dict(
                    os.environ,
                    {
                        "RUNNER_TEMP": temporary,
                        "CI": "true",
                        "RUNNER_TRACKING_ID": "owned-reader",
                    },
                    clear=True,
                ),
            ):
                if tracking == "owned-reader":
                    MODULE.main()
                    self.assertFalse(root.exists())
                    self.assertIsNotNone(child.poll())
                else:
                    with self.assertRaisesRegex(RuntimeError, "marker_present=false"):
                        MODULE.main()
                    self.assertTrue(root.exists())
                    self.assertIsNone(child.poll())

    @unittest.skipUnless(platform.system() == "Darwin", "macOS reader diagnostics")
    def test_rejected_reader_reports_safe_ownership_facts(self):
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
                self.assertRaises(RuntimeError) as failure,
            ):
                MODULE.main()
            message = str(failure.exception)
            self.assertIn(f"PID {child.pid}", message)
            self.assertIn("marker_present=false", message)
            self.assertIn("identity_changed=false", message)
            self.assertIn("executable=", message)
            self.assertNotIn("owned-reader", message)
            self.assertNotIn("other-reader", message)
            self.assertTrue(root.exists())
            self.assertIsNone(child.poll())

    @unittest.skipUnless(platform.system() == "Darwin", "macOS audit-token identity")
    def test_identity_change_refuses_to_signal_any_reader(self):
        with self.reader("owned-reader") as (temporary, root, child):
            api = MODULE.DarwinProcesses()
            original = api.token(child.pid)
            changed = api.token(child.pid)
            changed[7] += 1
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
                patch.object(MODULE, "DarwinProcesses", return_value=api),
                patch.object(api, "token", side_effect=[original, changed]),
                patch.object(api, "send") as send,
                self.assertRaisesRegex(RuntimeError, "identity_changed=true"),
            ):
                MODULE.main()
            send.assert_not_called()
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
            root = Path(temporary) / "xcsh-tool-installations.noindex"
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
                patch.object(
                    MODULE,
                    "darwin_readers"
                    if platform.system() == "Darwin"
                    else "linux_readers",
                    return_value={os.getpid()},
                ),
                self.assertRaisesRegex(RuntimeError, "cleanup caller"),
            ):
                MODULE.main()
            self.assertTrue(root.exists())

    @unittest.skipUnless(platform.system() == "Darwin", "macOS audit-token identity")
    def test_stale_audit_token_cannot_signal_live_reader(self):
        with self.reader("owned-reader") as (_, _, child):
            api = MODULE.DarwinProcesses()
            token = api.token(child.pid)
            token[7] += 1
            with self.assertRaises(ProcessLookupError):
                api.send(token, MODULE.signal.SIGTERM)
            self.assertIsNone(child.poll())

    def test_cleanup_removes_noindex_tools_and_preserves_sibling_data(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            parent = Path(temporary)
            root = parent / "xcsh-tool-installations.noindex"
            root.mkdir()
            (root / "tool.txt").write_text("disposable selected tool")
            sibling = parent / "xcsh-tool-installations"
            sibling.mkdir()
            evidence = sibling / "retained.txt"
            evidence.write_text("outside current ownership boundary")
            with patch.dict(os.environ, {"RUNNER_TEMP": temporary}, clear=True):
                MODULE.main()
            self.assertFalse(root.exists())
            self.assertEqual(evidence.read_text(), "outside current ownership boundary")

    def test_symlink_boundary_keeps_the_referenced_directory(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-reader-test-") as temporary:
            parent = Path(temporary)
            outside = parent / "outside"
            outside.mkdir()
            evidence = outside / "retained.txt"
            evidence.write_text("preserved")
            (parent / "xcsh-tool-installations.noindex").symlink_to(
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
