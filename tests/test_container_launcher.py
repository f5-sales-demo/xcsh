"""Launcher uses exact argument transport and private rootless mounts."""

import importlib.machinery
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
loader = importlib.machinery.SourceFileLoader(
    "launcher", str(ROOT / "scripts/xcsh-podman")
)
spec = importlib.util.spec_from_loader(loader.name, loader)
assert spec is not None
launcher = importlib.util.module_from_spec(spec)
loader.exec_module(launcher)


class LauncherTests(unittest.TestCase):
    def assert_forwarded(self, environment, arguments, expected):
        with (
            patch.dict(os.environ, environment, clear=True),
            patch(
                "sys.argv", ["xcsh-podman", "--image", "candidate", "run", *arguments]
            ),
            patch.object(launcher.shutil, "which", return_value="/usr/bin/podman"),
            patch.object(
                launcher, "run_options", return_value=["podman", "run", "candidate"]
            ),
            patch.object(launcher.os, "execvp") as execute,
        ):
            launcher.main()
            assert execute.call_args.args[1] == [
                "podman",
                "run",
                "candidate",
                *expected,
            ]

    def test_model_family_precedence_and_exact_forwarding(self):
        environment = {
            "XCSH_MODEL": "legacy-value",
            "XCSH_MODEL_FAMILY": "litellm/openai",
        }
        default = ["--model-family", "litellm/openai"]
        split = ["--model-family", "litellm/anthropic", "literal $(do-not-run)"]
        inline = ["--model-family=litellm/anthropic"]
        prompt = ["-p", "--", "--model-family=literal", "literal $(do-not-run)"]
        for arguments, expected in (
            (split, split),
            (inline, inline),
            ([], default),
            (["--mode", "json"], [*default, "--mode", "json"]),
            (prompt, [*default, *prompt]),
            (["--", "models"], [*default, "--", "models"]),
            (["--", "--"], [*default, "--", "--"]),
        ):
            with self.subTest(arguments=arguments):
                self.assert_forwarded(environment, arguments, expected)

    def test_saved_selection_and_empty_environment(self):
        for environment in ({}, {"XCSH_MODEL_FAMILY": "", "XCSH_MODEL": ""}):
            self.assert_forwarded(environment, [], [])
            self.assert_forwarded(environment, ["-p", "literal"], ["-p", "literal"])

    def test_legacy_only_fails_before_podman_without_value(self):
        with (
            patch.dict(os.environ, {"XCSH_MODEL": "private-legacy-value"}, clear=True),
            patch("sys.argv", ["xcsh-podman", "run", "-p", "--", "--model-family"]),
            patch.object(launcher.shutil, "which", return_value="/usr/bin/podman"),
            patch.object(launcher, "run_options") as options,
            self.assertRaisesRegex(ValueError, "Replace XCSH_MODEL") as error,  # noqa: PT027 - CI runs this suite with unittest.
        ):
            launcher.main()
        options.assert_not_called()
        assert "private-legacy-value" not in str(error.exception)
        explicit = ["--model-family", "litellm/openai"]
        self.assert_forwarded({"XCSH_MODEL": "legacy"}, explicit, explicit)

    def test_subcommands_and_information_flags_bypass_host_defaults(self):
        for arguments in (
            ["models", "list", "--json"],
            ["container-test"],
            ["--help"],
            ["-h"],
            ["-v"],
            ["--version"],
            ["--list-models", "litellm"],
            ["--list-models=litellm"],
            ["--mode", "json", "--help"],
        ):
            for environment in (
                {"XCSH_MODEL_FAMILY": "litellm/openai"},
                {"XCSH_MODEL": "legacy"},
            ):
                with self.subTest(arguments=arguments, environment=environment):
                    self.assert_forwarded(environment, arguments, arguments)

    def test_rootless_runtime_options_and_explicit_mounts(self):
        with tempfile.TemporaryDirectory() as directory:
            args = SimpleNamespace(
                connection="selected",
                image="candidate",
                workspace=directory,
                state="private-fixture",
                stdin=False,
                env=[],
                env_file=[],
                mount=[],
                credential=[],
                ca_cert=None,
                import_native=None,
            )
            with patch.object(
                launcher, "call", return_value='{"host":{"security":{"rootless":true}}}'
            ):
                argv = launcher.run_options(args)
            args.command = "test"
            with (
                patch.object(
                    launcher,
                    "call",
                    return_value='{"host":{"security":{"rootless":true}}}',
                ),
                patch.object(launcher.sys.stdin, "isatty", return_value=True),
                patch.object(launcher.sys.stdout, "isatty", return_value=True),
            ):
                captured = launcher.run_options(args)
            assert "--tty" not in captured
            assert "--interactive" not in captured
            assert "--read-only" in argv
            assert "--userns=keep-id:uid=1000,gid=1000" in argv
            assert "--cap-drop=all" in argv
            assert "private-fixture:/home/xcsh:z,U" in argv
            assert str(Path.home()) + ":/home/xcsh" not in argv
            with (
                patch.object(
                    launcher,
                    "call",
                    return_value='{"host":{"security":{"rootless":false}}}',
                ),
            ):
                rejected = False
                try:
                    launcher.run_options(args)
                except ValueError as error:
                    rejected = str(error) == "Rootless Podman is required"
                assert rejected


if __name__ == "__main__":
    unittest.main()
