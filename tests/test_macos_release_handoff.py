"""Exercise the macOS handoff contract using synthetic release data."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "ci-macos-release-handoff.py"
SPEC = importlib.util.spec_from_file_location("handoff", SCRIPT)
assert SPEC is not None
assert SPEC.loader is not None
HANDOFF = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HANDOFF)


def run_handoff(operation, manifest, tag, *extra, run="10", source_run="9"):
    """Run the CLI against only the synthetic fixture."""
    return subprocess.run(  # noqa: S603
        [
            sys.executable,
            str(SCRIPT),
            operation,
            str(manifest),
            tag,
            "a" * 40,
            source_run,
            run,
            *map(str, extra),
        ],
        capture_output=True,
        check=False,
    )


class MacOSReleaseHandoffTests(unittest.TestCase):
    """Check legacy and stapled asset handoffs."""

    def test_release_counts_binding_and_independent_homebrew_bytes(self):
        """Reject changed run identity, asset count, and published bytes."""
        for tag, count in (("v25.2.3", 28), ("v26.6.2", 32)):
            with self.subTest(tag=tag), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                assets = root / "assets"
                assets.mkdir()
                published = root / "published"
                published.mkdir()
                manifest = root / "manifest.json"
                release = root / "release.json"
                for name in HANDOFF.expected_assets(tag):
                    (assets / name).write_text(name)

                run_handoff(
                    "create", manifest, tag, "--assets", assets
                ).check_returncode()
                release_assets = [
                    {"name": name, "state": "uploaded", **asset}
                    for name, asset in json.loads(manifest.read_text())[
                        "assets"
                    ].items()
                ]
                release_assets.extend({"name": f"other-{index}"} for index in range(17))
                assert len(release_assets) == count
                receipt = {
                    "tag_name": tag,
                    "immutable": True,
                    "draft": False,
                    "prerelease": False,
                    "assets": release_assets,
                }
                release.write_text(json.dumps(receipt))
                for arch in ("arm64", "x64"):
                    extension = "dmg" if count == 32 else "zip"
                    name = f"xcsh-darwin-{arch}.{extension}"
                    (published / name).write_bytes((assets / name).read_bytes())

                args = ("--assets", published, "--release", release)
                run_handoff("verify-homebrew", manifest, tag, *args).check_returncode()
                assert (
                    run_handoff(
                        "verify-homebrew", manifest, tag, *args, run="11"
                    ).returncode
                    != 0
                )

                release_assets.pop()
                release.write_text(json.dumps(receipt))
                assert (
                    run_handoff("verify-homebrew", manifest, tag, *args).returncode != 0
                )
                release_assets.append({"name": "restored"})
                release.write_text(json.dumps(receipt))
                (published / name).write_text("tampered")
                assert (
                    run_handoff("verify-homebrew", manifest, tag, *args).returncode != 0
                )

    def test_reconstructed_compact_handoff_checks_original_signer_bytes(self):
        """The complete manifest accepts reassembly and rejects altered signer payloads."""
        tag = "v26.21.0"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            original = root / "original"
            original.mkdir()
            manifest = root / "manifest.json"
            staged = root / "assets"
            staged.mkdir()
            downloads = root / "downloads"
            for arch in ("arm64", "x64"):
                (downloads / f"release-binaries-macos-{arch}-signed").mkdir(
                    parents=True
                )
            for name in HANDOFF.expected_assets(tag):
                (original / name).write_text(name)
                arch = "arm64" if "arm64" in name else "x64"
                target = (
                    staged
                    if name.endswith(".zip")
                    else downloads / f"release-binaries-macos-{arch}-signed"
                )
                (target / name).write_text(name)
            run_handoff(
                "create", manifest, tag, "--assets", original
            ).check_returncode()

            stage = SCRIPT.with_name("ci-stage-macos-rehearsal-assets.sh")
            subprocess.run([str(stage), str(downloads), str(staged)], check=True)  # noqa: S603
            run_handoff("verify", manifest, tag, "--assets", staged).check_returncode()
            assert (
                run_handoff(
                    "verify", manifest, tag, "--assets", staged, run="11"
                ).returncode
                != 0
            )
            assert (
                run_handoff(
                    "verify", manifest, tag, "--assets", staged, source_run="123"
                ).returncode
                != 0
            )
            (staged / "xcsh-darwin-x64").write_text("tampered")
            assert (
                run_handoff("verify", manifest, tag, "--assets", staged).returncode != 0
            )
