"""Regression checks for Homebrew model picker release verification."""

# This suite runs in CI with the standard library unittest runner.
# ruff: noqa: PT027

import hashlib
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from io import StringIO
from unittest.mock import patch

from scripts.installed_agent_acceptance import model_picker_homebrew
from scripts.installed_agent_acceptance.common import AcceptanceError


class HomebrewPickerReleaseTest(unittest.TestCase):
    def test_recovers_busy_install_when_exact_version_appears(self):
        failure = subprocess.CompletedProcess([], 1, "", "hdiutil: Resource busy")
        with (
            patch.object(
                model_picker_homebrew,
                "installed_version",
                side_effect=["1.2.2", "1.2.3"],
            ),
            patch.object(model_picker_homebrew.time, "sleep"),
        ):
            assert (
                model_picker_homebrew.resolve_install(failure, "1.2.3")
                == "concurrent installation"
            )

    def test_busy_install_rejects_a_different_version(self):
        failure = subprocess.CompletedProcess([], 1, "", "hdiutil: Resource busy")
        with (
            patch.object(
                model_picker_homebrew, "installed_version", return_value="1.2.4"
            ),
            patch.object(model_picker_homebrew.time, "monotonic", side_effect=[0, 21]),
            self.assertRaises(AcceptanceError),
        ):
            model_picker_homebrew.resolve_install(failure, "1.2.3")

    def test_invalid_install_failure_does_not_recover_from_version_alone(self):
        failure = subprocess.CompletedProcess([], 1, "", "Checksum mismatch")
        with (
            patch.object(
                model_picker_homebrew, "installed_version", return_value="1.2.3"
            ),
            self.assertRaises(AcceptanceError),
        ):
            model_picker_homebrew.resolve_install(failure, "1.2.3")

    def test_rejects_changed_installed_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            file = pathlib.Path(directory) / "xcsh-darwin-arm64"
            file.write_bytes(b"fixture")
            manifest = {
                "version": "1.2.3",
                "arch": "arm64",
                "files": [
                    {
                        "name": file.name,
                        "sha256": hashlib.sha256(b"fixture").hexdigest(),
                    }
                ],
            }
            model_picker_homebrew.verify_release_files(
                manifest, "1.2.3", {file.name: file}
            )
            file.write_bytes(b"changed")
            with self.assertRaises(AcceptanceError):
                model_picker_homebrew.verify_release_files(
                    manifest, "1.2.3", {file.name: file}
                )

    def test_rejects_wrong_release_manifest(self):
        with self.assertRaises(AcceptanceError):
            model_picker_homebrew.verify_release_files(
                {"version": "1.2.4", "arch": "arm64", "files": []}, "1.2.3", {}
            )

    def test_refreshes_the_tap_before_upgrading_to_the_requested_cask(self):
        module = model_picker_homebrew

        def tap_version(version):
            return json.dumps({"casks": [{"version": version}]})

        with (
            patch.object(module, "installed_version", return_value="1.2.2"),
            patch.object(
                module,
                "checked",
                side_effect=[tap_version("1.2.2"), "", tap_version("1.2.3")],
            ) as commands,
            patch.object(
                module, "run", return_value=subprocess.CompletedProcess([], 0, "", "")
            ) as upgrade,
        ):
            assert module.install("1.2.3") == "Homebrew install"
            assert commands.call_args_list[1].args[0] == [
                module.BREW,
                "update",
                "--quiet",
            ]
            assert upgrade.call_args.args[0] == [
                module.BREW,
                "upgrade",
                "--cask",
                module.CASK,
            ]

    def test_failed_app_verification_stops_the_compound_check_before_live_calls(self):
        module = model_picker_homebrew
        stderr = StringIO()
        release = json.dumps(
            {
                "tagName": "v1.2.3",
                "isImmutable": True,
                "isDraft": False,
                "isPrerelease": False,
            }
        )
        provenance = json.dumps({"arch": "arm64", "version": "1.2.3"})
        with (
            patch.object(sys, "argv", ["model_picker_homebrew", "--tag", "v1.2.3"]),
            patch.object(module.platform, "system", return_value="Darwin"),
            patch.object(module.platform, "machine", return_value="arm64"),
            patch.object(module, "checked", side_effect=[release, provenance]),
            patch.object(module, "install", return_value="concurrent installation"),
            patch.object(
                module,
                "verify_install",
                side_effect=AcceptanceError("installed bytes changed"),
            ),
            patch.object(module, "check_litellm") as live,
            redirect_stderr(stderr),
        ):
            assert module.main() == 1
        live.assert_not_called()
        assert "FAIL installed app verification" in stderr.getvalue()


if __name__ == "__main__":
    unittest.main()
