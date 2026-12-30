"""Installed acceptance regressions for terminal startup and fixture commands."""

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from io import StringIO
from unittest.mock import Mock, call, patch

from scripts.installed_agent_acceptance.fixtures import Fixture, FixtureState
from scripts.installed_agent_acceptance.profiles import (
    make_profile,
    requires_interactive_family,
)
from scripts.installed_agent_acceptance.runner import run_startup_matrix
from scripts.installed_agent_acceptance.scenarios import (
    ProfileState,
    RunEvidence,
    RunOptions,
    ScenarioRun,
)
from scripts.installed_agent_acceptance.startup import StartupJourney
from scripts.installed_agent_acceptance.terminal import (
    INPUT_READY,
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

    def test_startup_observes_the_compact_family_banner_on_resume(self):
        journey = StartupJourney.__new__(StartupJourney)
        terminal = Mock()
        terminal.screen = Screen(rows=8, cols=36)
        terminal.screen.feed(
            "xcsh v34.0.1\r\n+--------------------+\r\n"
            "Anthropic · LiteLLM\r\nFixture transcript\r\n+-< 127:demo-app >------+"
        )

        def wait(predicate, label):
            assert label == "applied-restore"
            assert predicate()

        terminal.wait_for_startup.side_effect = wait
        with (
            patch.object(journey, "_terminal", terminal, create=True),
            patch.object(journey, "record_capture") as capture,
        ):
            journey.capture_ready("applied-restore", ":demo-app", startup=True)
        capture.assert_called_once_with("applied-restore")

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
        terminal.raw = ""
        terminal.launch_phase = "initial-launch"
        terminal.last_checkpoint = None
        terminal.launched_at = 0.0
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
                    side_effect=TerminalWaitError(
                        "input-handler", 90, 123, 7, "initial-launch", None
                    ),
                ),
                patch.object(runner, "cleanup") as cleanup,
            ):
                receipt = runner.execute()
            cleanup.assert_called_once()
        assert receipt["result"] == "fail"
        assert receipt["diagnostic"] == {
            "launchPhase": "initial-launch",
            "lastCompletedCheckpoint": None,
            "stage": "input-handler",
            "reason": "child-exited",
            "exitCode": 7,
            "elapsedMs": 123,
            "timeoutSeconds": 90,
        }

    @staticmethod
    def advance(
        terminal, clock, *, ready_at=None, frame_at=None, frame="Add Model Provider"
    ):
        def pump(timeout):
            clock[0] += timeout
            if ready_at is not None and clock[0] >= ready_at:
                terminal.raw = INPUT_READY
            if frame_at is not None and clock[0] >= frame_at:
                terminal.screen = Screen()
                terminal.screen.feed(frame)

        return pump

    def test_slow_startup_passes_after_the_interaction_deadline(self):
        terminal = self.terminal()
        terminal.screen = Screen()
        clock = [0.0]
        with (
            patch(
                "scripts.installed_agent_acceptance.terminal.time.monotonic",
                lambda: clock[0],
            ),
            patch.object(
                terminal,
                "pump",
                self.advance(terminal, clock, ready_at=28, frame_at=31),
            ),
            patch.object(terminal, "capture"),
        ):
            with self.assertRaises(TerminalWaitError) as original:  # noqa: PT027
                terminal.wait(lambda: INPUT_READY in terminal.raw, "input-handler")
            assert original.exception.timeout_seconds == 25
            ready_ms, screen_ms = terminal.wait_for_startup(
                lambda: "Add Model Provider" in terminal.screen.text(), "quiet-picker"
            )
        assert 28_000 <= ready_ms <= 28_050
        assert 31_000 <= screen_ms <= 31_050

    def test_startup_rejects_a_screen_first_observed_after_the_deadline(self):
        terminal = self.terminal()
        terminal.raw = INPUT_READY
        clock = [89.98]

        def delayed_pump(timeout):
            assert 0 < timeout < 0.05
            clock[0] = 90.01

        with (
            patch(
                "scripts.installed_agent_acceptance.terminal.time.monotonic",
                lambda: clock[0],
            ),
            patch.object(terminal, "pump", delayed_pump),
            patch.object(terminal, "capture"),
            self.assertRaises(TerminalWaitError) as failure,  # noqa: PT027 - keep the stdlib test runner
        ):
            terminal.wait_for_startup(lambda: clock[0] > 90, "picker")
        assert failure.exception.label == "picker"
        assert failure.exception.last_checkpoint == "input-handler"

    def test_failed_startup_cases_stay_red_and_report_only_safe_fields(self):
        cases = (
            (
                7,
                None,
                None,
                {"stage": "input-handler", "reason": "child-exited", "elapsedMs": 0},
            ),
            (None, None, None, {"stage": "input-handler"}),
            (
                None,
                80,
                85,
                {"stage": "quiet-picker", "lastCompletedCheckpoint": "input-handler"},
            ),
        )
        for exit_code, ready, frame, expected in cases:
            with (
                self.subTest(exit_code=exit_code, expected=expected),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = pathlib.Path(directory)
                (root / "private").mkdir()
                (root / "receipts").mkdir()
                options = RunOptions(
                    root / "fixture-cli", root, "deterministic", {}, root, None
                )
                terminal = self.terminal(exit_code)
                terminal.screen = Screen()
                clock = [0.0]
                output = StringIO()
                with (
                    patch(
                        "scripts.installed_agent_acceptance.terminal.time.monotonic",
                        lambda clock=clock: clock[0],
                    ),
                    patch.object(
                        terminal,
                        "pump",
                        self.advance(
                            terminal,
                            clock,
                            ready_at=ready,
                            frame_at=frame,
                            frame="private-viewport",
                        ),
                    ),
                    patch.object(terminal, "capture") as capture,
                    patch.object(terminal, "send") as send,
                    patch.object(terminal, "close"),
                    patch(
                        "scripts.installed_agent_acceptance.startup.Terminal",
                        return_value=terminal,
                    ),
                    patch("scripts.installed_agent_acceptance.startup.Fixture"),
                    patch(
                        "scripts.installed_agent_acceptance.startup.make_profile",
                        return_value=(root, root, {}, []),
                    ),
                    patch(
                        "scripts.installed_agent_acceptance.startup.StartupJourney.configure_provider"
                    ),
                    redirect_stdout(output),
                ):
                    assert run_startup_matrix(options, ["startup-quiet"], [36]) == 1
                capture.assert_called_once_with(f"failed-{expected['stage']}")
                send.assert_not_called()
                diagnostic = {
                    "launchPhase": "initial-launch",
                    "lastCompletedCheckpoint": None,
                    "reason": "deadline-exceeded",
                    "elapsedMs": 90_000,
                    "timeoutSeconds": 90,
                    "exitCode": exit_code,
                    **expected,
                }
                receipt = json.loads(
                    (root / "receipts/startup-quiet-36.json").read_text()
                )
                summary = json.loads((root / "receipts/summary.json").read_text())
                assert receipt["result"] == summary["result"] == "fail"
                assert (
                    receipt["diagnostic"]
                    == summary["runs"][0]["diagnostic"]
                    == diagnostic
                )
                assert "private-viewport" not in json.dumps(receipt)
                prefix = "startup-quiet 36: fail "
                logged = output.getvalue().splitlines()
                assert len(logged) == 1
                assert logged[0].startswith(prefix)
                assert json.loads(logged[0][len(prefix) :]) == diagnostic

    def test_quiet_startup_waits_for_escape_before_typing(self):
        journey = StartupJourney.__new__(StartupJourney)
        journey.case = "startup-quiet"
        terminal = Mock()
        picker = "Add Model Provider"
        terminal.screen.text.return_value = picker
        terminal.has_editor.return_value = True

        def wait(predicate, label):
            assert label == "quiet-picker-dismissed"
            terminal.send.assert_called_once_with("\x1b")
            assert not predicate()
            terminal.screen.text.return_value = ""
            assert predicate()

        terminal.wait.side_effect = wait
        with (
            patch.object(journey, "_terminal", terminal, create=True),
            patch.object(journey, "capture"),
        ):
            journey.exercise(Mock(), Mock(), "", ([], {}, Mock()), None)
        assert terminal.send.call_args_list == [call("\x1b"), call("/help")]

    def test_relaunch_gets_a_fresh_budget_and_checkpoint_state(self):
        clock = [0.0]
        with (
            tempfile.TemporaryDirectory() as directory,
            patch(
                "scripts.installed_agent_acceptance.terminal.time.monotonic",
                lambda: clock[0],
            ),
        ):
            root = pathlib.Path(directory)
            args = [sys.executable, "-c", "import time; time.sleep(60)"]
            for index, phase in enumerate(("initial-launch", "saved-profile-relaunch")):
                with self.subTest(phase=phase):
                    private = root / phase
                    private.mkdir()
                    clock[0] = index * 100.0
                    with closing(
                        Terminal(args, {}, root, private, launch_phase=phase)
                    ) as terminal:
                        assert terminal.last_checkpoint is None
                        assert not terminal.raw
                        start = clock[0]
                        with patch.object(
                            terminal,
                            "pump",
                            self.advance(
                                terminal,
                                clock,
                                ready_at=start + 76,
                                frame_at=start + 88,
                            ),
                        ):

                            def picker_visible(terminal: Terminal = terminal) -> bool:
                                return "Add Model Provider" in terminal.screen.text()

                            _, screen_ms = terminal.wait_for_startup(
                                picker_visible, "picker"
                            )
                        assert 88_000 <= screen_ms <= 88_050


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


class ModelAdmissionTest(unittest.TestCase):
    def test_published_deterministic_profile_uses_supported_model_admission(self):
        for version, expects_family in (("xcsh/26.30.1", False), ("xcsh/27.0.0", True)):
            with (
                self.subTest(version=version),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = pathlib.Path(directory)
                fixture = Mock(
                    spec=Fixture,
                    scenario="automatic-startup",
                    shared_profiles=False,
                    urls={
                        "context-a": "https://tenant.example.test",
                        "inherited": "https://inherited.example.test",
                    },
                    state=FixtureState("automatic-startup"),
                    provider_url="https://provider.example.test",
                )
                profile, _, _, args = make_profile(
                    root,
                    fixture,
                    root / "xcsh",
                    "deterministic",
                    root,
                    None,
                    scripted_family=requires_interactive_family(version),
                )
                agent = profile / "config/agent"
                config = json.loads((agent / "config.yml").read_text())
                if expects_family:
                    assert "--model" not in args
                    assert "--provider" not in args
                    assert (
                        config["routing"]["defaultModelFamily"] == "litellm/anthropic"
                    )
                    receipts = list((agent / "litellm-audit").glob("*/*.json"))
                    assert {
                        json.loads(receipt.read_text())["id"] for receipt in receipts
                    } == set(fixture.state.model_ids)
                    assert len(receipts) == 3
                else:
                    assert args[-4:] == [
                        "--provider",
                        "anthropic",
                        "--model",
                        "claude-sonnet-4-5",
                    ]
                    assert "routing" not in config


def load_tests(
    loader: unittest.TestLoader, suite: unittest.TestSuite, _pattern: str | None
) -> unittest.TestSuite:
    """Include startup regressions in the existing installed acceptance suite."""
    suite.addTests(loader.loadTestsFromTestCase(TerminalScreenTest))
    suite.addTests(loader.loadTestsFromTestCase(TerminalWaitTest))
    suite.addTests(loader.loadTestsFromTestCase(InstalledCommandTest))
    suite.addTests(loader.loadTestsFromTestCase(ModelAdmissionTest))
    return suite
