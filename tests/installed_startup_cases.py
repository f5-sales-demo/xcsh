"""Installed acceptance regressions for terminal startup and fixture commands."""

import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

from scripts.installed_agent_acceptance.scenarios import (
    ProfileState,
    RunEvidence,
    RunOptions,
    ScenarioRun,
)
from scripts.installed_agent_acceptance.terminal import (
    Screen,
    Terminal,
    TerminalWaitError,
)


class TerminalScreenTest(unittest.TestCase):
    def test_alternate_screen_restores_the_editor_and_cursor(self):
        screen = Screen(rows=3, cols=30)
        screen.feed("Model high\r\n+- 0% >")
        screen.feed("\x1b[?1049h\x1b[HReview fast mode")
        assert screen.text().strip() == "Review fast mode"
        screen.feed("\x1b[?1049l")
        screen.feed(" editor")
        assert screen.text().strip() == "Model high\n+- 0% > editor"

    def test_context_indicator_is_read_from_the_editor_border(self):
        terminal = Terminal.__new__(Terminal)
        terminal.screen = Mock()
        terminal.screen.text.return_value = (
            "Available profiles include 127:example-old\n"
            "+- model and editor status -----------+"
        )
        assert not terminal.has_context_indicator()
        terminal.screen.text.return_value = (
            "No active context\n+- model status -----< 127:example-old >-+"
        )
        assert terminal.has_context_indicator()


class TerminalWaitTest(unittest.TestCase):
    @staticmethod
    def terminal(exit_code: int | None = None) -> Terminal:
        terminal = Terminal.__new__(Terminal)
        process = Mock()
        process.poll.return_value = exit_code
        terminal.process = process
        return terminal

    def test_readiness_in_the_final_read_is_accepted(self):
        terminal = self.terminal()
        now = 0.0

        def pump(timeout):
            nonlocal now
            assert timeout == 0.02
            now = 0.021

        with (
            patch.object(terminal, "pump", side_effect=pump),
            patch.object(terminal, "capture") as capture,
            patch(
                "scripts.installed_agent_acceptance.terminal.time.monotonic",
                lambda: now,
            ),
        ):
            assert terminal.wait(lambda: now > 0, "input-handler", seconds=0.02) == 21
        capture.assert_not_called()

    def test_readiness_deadline_caps_the_last_poll_and_reports_timing(self):
        terminal = self.terminal()
        now = 0.0

        def pump(timeout):
            nonlocal now
            now += timeout

        with (
            patch.object(terminal, "pump", side_effect=pump) as read,
            patch.object(terminal, "capture") as capture,
            patch(
                "scripts.installed_agent_acceptance.terminal.time.monotonic",
                lambda: now,
            ),
            self.assertRaises(TerminalWaitError) as failure,  # noqa: PT027 - keep the stdlib test runner
        ):
            terminal.wait(lambda: False, "input-handler", seconds=0.02)
        read.assert_called_once_with(0.02)
        capture.assert_called_once_with("failed-input-handler")
        assert failure.exception.exit_code is None
        assert failure.exception.elapsed_ms == 20
        assert failure.exception.label == "input-handler"

    def test_child_exit_is_reported_without_waiting_for_readiness(self):
        terminal = self.terminal(exit_code=7)
        with (
            patch.object(terminal, "pump") as read,
            patch.object(terminal, "capture"),
            self.assertRaises(TerminalWaitError) as failure,  # noqa: PT027 - keep the stdlib test runner
        ):
            terminal.wait(lambda: False, "input-handler", seconds=90)
        read.assert_not_called()
        assert failure.exception.exit_code == 7

    def test_startup_exit_reports_only_allowlisted_diagnostics(self):
        with tempfile.TemporaryDirectory() as directory:
            runner = ScenarioRun.__new__(ScenarioRun)
            runner.private = pathlib.Path(directory)
            runner.evidence = RunEvidence({})
            with (
                patch.object(
                    runner,
                    "initialize",
                    side_effect=TerminalWaitError("input-handler", 90, 123, 7),
                ),
                patch.object(runner, "cleanup") as cleanup,
            ):
                receipt = runner.execute()
            cleanup.assert_called_once()
        assert receipt["result"] == "fail"
        assert receipt["diagnostic"] == {
            "stage": "input-handler",
            "reason": "child-exited",
            "exitCode": 7,
            "elapsedMs": 123,
            "timeoutSeconds": 90,
        }


class InstalledCommandTest(unittest.TestCase):
    def test_plugin_timeout_reports_a_safe_diagnostic(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / "config/agent").mkdir(parents=True)
            runner = ScenarioRun.__new__(ScenarioRun)
            runner.scenario = "plugin-failure"
            runner.private = root
            runner.options = RunOptions(
                root / "fixture-cli", root, "deterministic", {}, root, None
            )
            runner.state = ProfileState(root, root, {}, [])
            runner.fixture = Mock(state=Mock(tokens={"context-b": "synthetic"}))
            runner.evidence = RunEvidence({})
            timeout = subprocess.TimeoutExpired(
                ["private-command"],
                90,
                output=b"private stdout",
                stderr=b"private stderr",
            )
            with (
                patch(
                    "scripts.installed_agent_acceptance.scenarios.subprocess.run",
                    side_effect=timeout,
                ) as run,
                self.assertRaises(subprocess.TimeoutExpired),  # noqa: PT027 - keep the stdlib test runner
            ):
                runner.plugin()
            assert run.call_args.kwargs["timeout"] == 90
            assert runner.evidence.receipt["diagnostic"] == {
                "stage": "plugin-status",
                "reason": "deadline-exceeded",
                "timeoutSeconds": 90,
            }
            assert (root / "plugin.stdout").read_bytes() == b"private stdout"
            assert (root / "plugin.stderr").read_bytes() == b"private stderr"


def load_tests(
    loader: unittest.TestLoader, suite: unittest.TestSuite, _pattern: str | None
) -> unittest.TestSuite:
    """Include startup regressions in the existing installed acceptance suite."""
    suite.addTests(loader.loadTestsFromTestCase(TerminalScreenTest))
    suite.addTests(loader.loadTestsFromTestCase(TerminalWaitTest))
    suite.addTests(loader.loadTestsFromTestCase(InstalledCommandTest))
    return suite
