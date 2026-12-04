# Stdlib unittest matches the repository harness without an installed test dependency.
# ruff: noqa: PT009, PT027
import importlib.util
import io
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import prototype_support as support
from prototype_support import (
    atomic_json,
    capture,
    extract_snapshot,
    require_accepted,
    validate_identity,
    verify_hash,
    verify_signature,
)

spec = importlib.util.spec_from_file_location(
    "prototype_mac", Path(__file__).resolve().parents[1] / "scripts/prototype_mac.py"
)
assert spec is not None
assert spec.loader is not None
workflow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workflow)
spec = importlib.util.spec_from_file_location(
    "prototype_worker",
    Path(__file__).resolve().parents[1] / "scripts/prototype_worker.py",
)
assert spec is not None
assert spec.loader is not None
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class BuilderCredentialTests(unittest.TestCase):
    def test_builder_uses_cached_login_without_recording_token_output(self):
        token = "fixture-" + uuid.uuid4().hex
        with (
            patch.dict(os.environ, {}, clear=True),
            patch.object(worker.shutil, "which", return_value="/approved/gh"),
            patch.object(
                worker.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], 0, token + "\n", ""),
            ) as query,
            patch.object(worker, "run") as logged_command,
        ):
            self.assertEqual(
                worker.builder_github_environment(), {"GITHUB_TOKEN": token}
            )
            self.assertEqual(query.call_args.args[0], ["/approved/gh", "auth", "token"])
            self.assertTrue(query.call_args.kwargs["capture_output"])
            logged_command.assert_not_called()

    def test_builder_keeps_explicit_credential_and_ignores_failed_login_output(self):
        with (
            patch.dict(
                os.environ, {"GITHUB_TOKEN": "fixture-explicit-token"}, clear=True
            ),
            patch.object(worker.subprocess, "run") as query,
        ):
            self.assertEqual(
                worker.builder_github_environment(),
                {"GITHUB_TOKEN": "fixture-explicit-token"},
            )
            query.assert_not_called()
        with (
            patch.dict(os.environ, {}, clear=True),
            patch.object(worker.shutil, "which", return_value="/approved/gh"),
            patch.object(
                worker.subprocess,
                "run",
                return_value=subprocess.CompletedProcess(
                    [], 1, "unusable output", "failure"
                ),
            ),
        ):
            self.assertEqual(worker.builder_github_environment(), {})


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.tmp_path = tempfile.mkdtemp(prefix="prototype-test-")
        self.addCleanup(shutil.rmtree, self.tmp_path)
        self.root = Path(self.tmp_path) / "source"
        self.root.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Prototype fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        for name, text in {
            "feature.ts": "original",
            "native.rs": "original",
            "deleted.ts": "gone",
        }.items():
            (self.root / name).write_text(text)
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")

    def git(self, *args):
        return subprocess.check_output(["/usr/bin/git", "-C", str(self.root), *args])  # noqa: S603 - Owned Git fixture.

    def snap(self, selected=()):
        out = Path(self.tmp_path) / "snapshot.tar.gz"
        identity = capture(self.root, out, list(selected))
        target = Path(self.tmp_path) / "unpacked"
        target.mkdir(exist_ok=True)
        extract_snapshot(out, target, identity)
        return identity, target, out

    def test_committed_snapshot_is_reproducible(self):
        identity, target, _ = self.snap()
        again = capture(self.root, Path(self.tmp_path) / "again.tar.gz", [])
        self.assertFalse(identity["dirty"])
        self.assertEqual(identity["snapshot_sha256"], again["snapshot_sha256"])
        self.assertEqual((target / "feature.ts").read_text(), "original")

    def test_dirty_typescript_native_deletion_and_selected_untracked(self):
        (self.root / "feature.ts").write_text("new feature")
        (self.root / "native.rs").write_text("new native")
        (self.root / "deleted.ts").unlink()
        (self.root / "selected.ts").write_text("selected")
        (self.root / "ignored.ts").write_text("omit")
        identity, target, _ = self.snap(["selected.ts"])
        self.assertTrue(identity["dirty"])
        self.assertEqual((target / "native.rs").read_text(), "new native")
        self.assertEqual((target / "feature.ts").read_text(), "new feature")
        self.assertTrue((target / "selected.ts").exists())
        self.assertFalse((target / "deleted.ts").exists())
        self.assertFalse((target / "ignored.ts").exists())
        self.assertFalse((target / ".git").exists())

    def test_tracked_credentials_and_build_outputs_are_excluded(self):
        for name in (
            ".env",
            "secret.pem",
            "node_modules/leak.ts",
            "target/build.rs",
            ".xcsh/state.json",
        ):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text("private")
        self.git("add", "-f", ".")
        self.git("commit", "-qm", "excluded")
        _, target, _ = self.snap()
        self.assertFalse((target / "secret.pem").exists())
        self.assertFalse((target / "node_modules").exists())
        self.assertFalse((target / ".xcsh").exists())

    def test_untracked_credentials_and_escaping_symlinks_rejected(self):
        (self.root / ".env").write_text("private")
        with self.assertRaises(ValueError):
            self.snap([".env"])
        (self.root / "link.ts").symlink_to("../outside")
        with self.assertRaises(ValueError):
            self.snap(["link.ts"])

    def test_source_race_rejected_and_partial_archive_removed(self):

        original = support.scan
        calls = 0

        def racing(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                (self.root / "feature.ts").write_text("concurrent edit")
            return original(*args)

        out = Path(self.tmp_path) / "snapshot.tar.gz"
        with (
            patch.object(support, "scan", racing),
            self.assertRaisesRegex(ValueError, "changed"),
        ):
            capture(self.root, out, [])
        self.assertFalse(out.exists())

    def test_tar_traversal_and_tampering_rejected(self):
        identity, _, out = self.snap()
        with tarfile.open(out, "w:gz") as archive:
            info = tarfile.TarInfo("../escape")
            info.size = 4
            archive.addfile(info, io.BytesIO(b"oops"))
        target = Path(self.tmp_path) / "malicious"
        target.mkdir()
        with self.assertRaises(ValueError):
            extract_snapshot(out, target, identity)
        self.assertFalse((target.parent / "escape").exists())

    def test_transfer_hash_and_notarization_failure(self):
        file = self.root / "feature.ts"
        with self.assertRaisesRegex(ValueError, "hash"):
            verify_hash(file, "0" * 64)
        for result in (
            {"status": "Rejected", "id": "id"},
            {"status": "In Progress"},
            {},
        ):
            with self.assertRaises(ValueError):
                require_accepted(result)
        self.assertEqual(
            require_accepted({"status": "Accepted", "id": "ticket"}), "ticket"
        )

    def test_identity_rejects_path_injection(self):
        identity, _, _ = self.snap()
        validate_identity(identity)
        identity["build_id"] = "../escape"
        with self.assertRaises(ValueError):
            validate_identity(identity)

    def test_invalid_signature_team_timestamp_and_entitlements_rejected(self):
        good = "Authority=Developer ID Application: Fixture\nTeamIdentifier=97ZYL78T5F\nTimestamp=Dec 3, 2026\nflags=0x10000(runtime)\n"
        for details in (
            good.replace("97ZYL78T5F", "OTHER"),
            good.replace("Dec 3, 2026", "none"),
            good.replace("(runtime)", "(adhoc)"),
        ):
            result = subprocess.CompletedProcess([], 0, b"", details.encode())
            with (
                patch("prototype_support.run"),
                patch("prototype_support.subprocess.run", return_value=result),
                self.assertRaises(ValueError),
            ):
                verify_signature(self.root / "feature.ts")

    def test_stapling_failure_stops_before_disk_image_attachment(self):
        receipt = {"identity": {"build_id": "20261203T000000Z-123456abcdef"}}
        calls = []

        def failing(args, **kwargs):
            calls.append(args)
            if args[:3] == ["xcrun", "stapler", "validate"]:
                message = "Invalid stapling"
                raise RuntimeError(message)
            return b""

        with (
            patch.object(workflow, "candidate_receipt", return_value=receipt),
            patch.object(workflow, "verify_signature"),
            patch.object(workflow, "run", failing),
            self.assertRaisesRegex(RuntimeError, "stapling"),
        ):
            workflow.install(self.root, Path(self.tmp_path))
        self.assertFalse(any(args[0] == "hdiutil" for args in calls))

    def test_launcher_preserves_working_directory_and_literal_arguments(self):
        store = Path(self.tmp_path) / "candidate store"
        store.mkdir()
        build_id = "20261203T000000Z-123456abcdef"
        directory = store / build_id
        binary = directory / "xcsh Prototype.app/Contents/MacOS/xcsh-darwin-arm64"
        binary.parent.mkdir(parents=True)
        binary.write_text(
            "#!/usr/bin/env python3\nimport os,sys,json\nprint(json.dumps({'cwd':os.getcwd(),'args':sys.argv[1:]}))\n"
        )
        binary.chmod(0o755)
        atomic_json(
            directory / "receipt.json",
            {"identity": {"build_id": build_id}, "gates": {"macbook_smoke": True}},
        )
        atomic_json(store / "selection.json", {"current": build_id})
        bin_dir = Path(self.tmp_path) / "bin"
        workflow.launcher(store, bin_dir)
        args = ["a b", "$(touch forbidden)", "`literal`", "quote'\"", "line\nnext"]
        result = json.loads(
            subprocess.check_output(  # noqa: S603 - Owned fixture launcher, no shell.
                [str(bin_dir / "xcsh-prototype"), *args], cwd=self.root
            )
        )
        self.assertEqual(result, {"cwd": str(self.root.resolve()), "args": args})
        self.assertFalse((self.root / "forbidden").exists())

    def test_capture_only_and_failed_candidates_can_be_released_safely(self):
        identity, _, _ = self.snap()
        store = Path(self.tmp_path) / "store"
        directory = store / identity["build_id"]
        directory.mkdir(parents=True)
        atomic_json(
            directory / "retention.json",
            {"identity": identity, "owner": "xcsh prototype workflow"},
        )
        self.assertEqual(
            workflow.retained_directory(store, identity["build_id"])[0], directory
        )
        with self.assertRaises(ValueError):
            workflow.retained_directory(store, "../outside")

    def test_timeout_stops_a_child_writer_before_cleanup(self):
        written = Path(self.tmp_path) / "child-writes.txt"
        child_code = "import time,sys\nf=open(sys.argv[1],'a')\nwhile True:\n f.write('x');f.flush();time.sleep(0.03)\n"
        parent_code = "import subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',sys.argv[1],sys.argv[2]])\ntime.sleep(20)\n"
        with self.assertRaises(subprocess.TimeoutExpired):
            support.run(
                [sys.executable, "-c", parent_code, child_code, str(written)],
                timeout=0.3,
            )
        size = written.stat().st_size
        time.sleep(0.15)
        self.assertEqual(written.stat().st_size, size)

    def test_remote_cleanup_rejects_an_active_worker(self):
        directory = Path(self.tmp_path)
        atomic_json(directory / "worker-owner.json", {"pid": os.getpid()})
        with self.assertRaisesRegex(RuntimeError, "active"):
            worker.require_idle(directory)
        self.assertTrue(directory.exists())

    def test_native_signing_input_isolated_from_shared_hardlink(self):
        cache = Path(self.tmp_path) / "shared-cache.node"
        cache.write_bytes(b"original")
        file = self.root / "native.node"
        file.hardlink_to(cache)
        worker.isolate_native(file, self.root)
        file.write_bytes(b"candidate signed payload")
        self.assertEqual(cache.read_bytes(), b"original")
        with self.assertRaises(ValueError):
            worker.isolate_native(cache, self.root)

    def test_app_identity_uses_resources_directory_for_the_apple_seal(self):
        identity, _, _ = self.snap()
        root = Path(self.tmp_path) / "build"
        root.mkdir()
        binary = self.root / "candidate"
        binary.write_bytes(b"compiled fixture")
        native = self.root / "fixture.node"
        native.write_bytes(b"native fixture")
        context = worker.BuildContext(
            root,
            self.root,
            {},
            identity,
            {},
            "/fixture/bun",
            "1.4.5",
            "1.0.0-prototype",
        )
        release_plist = plistlib.dumps(
            {
                "CFBundleIdentifier": "com.f5.xcsh",
                "CFBundleExecutable": "xcsh-darwin-arm64",
            }
        )

        def command(args, **kwargs):
            return release_plist if len(args) > 1 and args[1] == "-e" else b""

        with (
            patch.object(worker, "run", command),
            patch.object(worker, "sign"),
            patch.object(worker, "notarize", return_value="ticket"),
            patch.object(worker, "staple"),
        ):
            app, ticket = worker.stage_app(context, binary, [native])
        self.assertEqual(ticket, "ticket")
        self.assertEqual(
            json.loads((app / "Contents/Resources/prototype.json").read_text()),
            identity,
        )
        self.assertFalse((app / "Contents/Resources.prototype.json").exists())
        self.assertEqual(
            plistlib.loads((app / "Contents/Info.plist").read_bytes())[
                "CFBundleIdentifier"
            ],
            "com.f5.xcsh.prototype",
        )

    def test_old_branch_runtime_adapter_preserves_feature_code(self):
        tree = Path(self.tmp_path) / "old source"
        (tree / "scripts").mkdir(parents=True)
        (tree / "packages/coding-agent/src/cli").mkdir(parents=True)
        compiler = tree / "scripts/ci-release-build-binaries.ts"
        compiler.write_text(
            "const feature = 42;\nconst defines = {...vertexBuildDefines(Bun.env, true)};\n"
        )
        bootstrap = tree / "packages/coding-agent/src/cli-bootstrap.ts"
        bootstrap.write_text('#!/usr/bin/env bun\nawait import("./cli");\n')
        update = tree / "packages/coding-agent/src/cli/update-cli.ts"
        update.write_text(
            "function update() {\n\tdeps.stdout(chalk.dim(`Current version: ${deps.currentVersion}`));\n}\n"
        )
        tooling = Path(self.tmp_path) / "tooling"
        tooling.mkdir()
        (tooling / "prototype-identity.ts").write_text(
            "export const identity = true;\n"
        )
        (tooling / "prototype-build-identity.ts").write_text(
            "export const defines = true;\n"
        )
        worker.prepare_runtime(tree, tooling)
        self.assertIn("const feature = 42", compiler.read_text())
        self.assertIn("await prototypeBuildDefines()", compiler.read_text())
        self.assertIn("--prototype-identity", bootstrap.read_text())
        self.assertIn("cannot self-update", update.read_text())


if __name__ == "__main__":
    unittest.main()
