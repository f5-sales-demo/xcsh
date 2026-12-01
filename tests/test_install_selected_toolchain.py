# ruff: noqa: PT009, PT027 - these tests use the repository's standard-library unittest harness.
import hashlib
import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

SOURCE = (
    Path(__file__).resolve().parents[1] / "scripts" / "install_selected_toolchain.py"
)
SPEC = importlib.util.spec_from_file_location("install_selected", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class SelectedInstallationTests(unittest.TestCase):
    def test_relocated_cache_reuses_verified_relative_executable_without_download(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-install-test-") as temporary:
            root = Path(temporary)
            destination = root / "zig-0.17.1-x86_64-linux"
            destination.mkdir()
            binary = destination / "zig"
            binary.write_bytes(b"verified binary")
            receipt = {
                "archiveSha256": "a" * 64,
                "executableSha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
                "relativeExecutable": "zig",
                "executable": "/previous-run/zig",
            }
            (destination / ".selection.json").write_text(json.dumps(receipt))
            selection = {
                "zig": "0.17.1",
                "assets": {
                    "zig": {
                        "x86_64-linux": {
                            "url": "https://example.invalid/tool.zip",
                            "sha256": "a" * 64,
                        }
                    }
                },
            }
            with (
                patch.object(MODULE, "target", return_value="x86_64-linux"),
                patch.object(
                    MODULE.urllib.request,
                    "urlopen",
                    side_effect=AssertionError("cache must not download"),
                ),
            ):
                self.assertEqual(MODULE.install(selection, "zig", root), binary)
                binary.write_bytes(b"tampered binary")
                with self.assertRaisesRegex(ValueError, "verified receipt"):
                    MODULE.install(selection, "zig", root)
                receipt["relativeExecutable"] = "../outside"
                (destination / ".selection.json").write_text(json.dumps(receipt))
                with self.assertRaisesRegex(ValueError, "escapes"):
                    MODULE.install(selection, "zig", root)

    def test_archive_checksum_and_traversal_fail_before_installation(self):
        with tempfile.TemporaryDirectory(prefix="xcsh-archive-test-") as temporary:
            root = Path(temporary)
            archive = root / "tool.zip"
            with zipfile.ZipFile(archive, "w") as output:
                output.writestr("../escaped", b"payload")
            with self.assertRaisesRegex(ValueError, "checksum mismatch"):
                MODULE.extract_verified(archive, root / "bad-checksum", "0" * 64)
            self.assertFalse((root / "bad-checksum").exists())
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, "escapes"):
                MODULE.extract_verified(archive, root / "extracted", digest)
            self.assertFalse((root / "escaped").exists())

    def test_bun_archive_selection_uses_supported_native_host_names(self):
        selection = {
            "assets": {
                "bun": {
                    name: {"url": "https://example.invalid/" + name, "sha256": "a" * 64}
                    for name in [
                        "bun-linux-x64.zip",
                        "bun-linux-x64-baseline.zip",
                        "bun-darwin-aarch64.zip",
                        "bun-windows-x64.zip",
                    ]
                }
            }
        }
        for host, name in [
            ("x86_64-linux", "bun-linux-x64-baseline.zip"),
            ("aarch64-macos", "bun-darwin-aarch64.zip"),
            ("x86_64-windows", "bun-windows-x64.zip"),
        ]:
            self.assertTrue(
                MODULE.archive_metadata(selection, "bun", host)["url"].endswith(name)
            )


if __name__ == "__main__":
    unittest.main()
