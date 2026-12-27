# Stdlib unittest matches the repository harness without an installed test dependency.
# ruff: noqa: PT009, PT027
import importlib.util
import io
import json
import os
import plistlib
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
import uuid
from argparse import Namespace
from contextlib import ExitStack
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


class BuilderSlotTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="prototype-slots-")
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.lock = self.home / "Library/Caches/xcsh-prototype/build.lock"

    def task(self, name):
        directory = self.home / name
        directory.mkdir()
        return directory

    def test_four_slots_and_reuse_after_failure(self):
        tasks = [self.task(f"worker-{index}") for index in range(5)]
        failure_message = "test failure"
        with patch.dict(os.environ, {"HOME": str(self.home)}), ExitStack() as active:
            for task in tasks[:3]:
                active.enter_context(worker.operation(task))
                active.enter_context(worker.build_slot(task))
            with (
                self.assertRaisesRegex(ValueError, "test failure"),
                worker.operation(tasks[3]),
                worker.build_slot(tasks[3]),
            ):
                self.assertEqual(len(list(self.lock.glob("slot-*.json"))), 4)
                with (
                    worker.operation(tasks[4]),
                    self.assertRaisesRegex(RuntimeError, "All 4 .* slots are busy"),
                    worker.build_slot(tasks[4]),
                ):
                    self.fail("Unexpected fifth active build")
                raise ValueError(failure_message)
            with worker.operation(tasks[4]), worker.build_slot(tasks[4]):
                self.assertEqual(len(list(self.lock.glob("slot-*.json"))), 4)
        self.assertFalse(self.lock.exists())

    def test_legacy_worker_exclusion_is_preserved(self):
        self.lock.mkdir(parents=True)
        marker = self.lock / "owner.json"
        atomic_json(marker, {"pid": os.getpid()})
        task = self.task("parallel-worker")
        with (
            patch.dict(os.environ, {"HOME": str(self.home)}),
            worker.operation(task),
            self.assertRaisesRegex(RuntimeError, "A legacy prototype build owns"),
            worker.build_slot(task),
        ):
            self.fail("Unexpected overlap with a legacy build")
        self.assertTrue(marker.is_file())

    def test_terminated_worker_slot_waits_for_its_command_group(self):
        self.lock.mkdir(parents=True)
        (self.lock / "parallel-v1").touch()
        interrupted = self.task("interrupted")
        command = interrupted / "command-owner.json"
        atomic_json(command, {"process_group": os.getpgrp()})
        slot = self.lock / "slot-1.json"
        atomic_json(slot, {"task": str(interrupted)})
        task = self.task("next-build")
        with patch.dict(os.environ, {"HOME": str(self.home)}), worker.operation(task):
            with worker.build_slot(task):
                self.assertTrue(slot.is_file())
                self.assertTrue((self.lock / "slot-2.json").is_file())
            self.assertTrue(slot.is_file())
            command.unlink()
            with worker.build_slot(task):
                self.assertEqual(json.loads(slot.read_text())["task"], str(task))
        self.assertFalse(self.lock.exists())


class BuilderBunTests(unittest.TestCase):
    def test_build_reuses_the_indexes_verified_by_bootstrap(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)

            def extract(_archive, tree, _identity):
                (tree / "package.json").write_text('{"packageManager":"bun@1.5.0"}')
                package = tree / "packages/natives/package.json"
                package.parent.mkdir(parents=True)
                package.write_text('{"version":"1.0.0"}')

            with (
                patch.object(worker, "extract_snapshot", side_effect=extract),
                patch.object(worker.shutil, "which", return_value="/builder/bin/bun"),
                patch.object(worker, "run", return_value=b"1.5.0") as run,
                patch.object(worker, "prepare_runtime"),
                patch.object(worker, "builder_github_environment", return_value={}),
                patch("sys.stdout", new_callable=io.StringIO),
            ):
                context = worker.prepare_build(
                    root,
                    {
                        "bun": "/builder/bin/bun",
                        "vertex": {
                            "clientId": "fixture-client",
                            "clientSecret": "fixture-secret",
                        },
                    },
                    {
                        "identity": {
                            "base_commit": "a" * 40,
                            "build_id": "20261224T000000Z-123456abcdef",
                        }
                    },
                )
            bootstrap = next(
                call
                for call in run.call_args_list
                if call.args[0] == ["bash", "scripts/ci-bun-install.sh"]
            )
            self.assertEqual(
                bootstrap.kwargs["env"]["XCSH_DOCUMENTATION_INDEX_MODE"], "prebuilt"
            )
            self.assertEqual(context.env["XCSH_DOCUMENTATION_INDEX_MODE"], "prebuilt")

    def test_version_mismatch_stops_before_dependency_installation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)

            def extract(_archive, tree, _identity):
                (tree / "package.json").write_text('{"packageManager":"bun@1.5.0"}')

            with (
                patch.object(worker, "extract_snapshot", side_effect=extract),
                patch.object(worker.shutil, "which", return_value="/builder/bin/bun"),
                patch.object(worker, "run", return_value=b"1.4.5") as run,
                patch("sys.stdout", new_callable=io.StringIO) as output,
                self.assertRaisesRegex(RuntimeError, "verified Bun 1.5.0 executable"),
            ):
                worker.prepare_build(
                    root, {"bun": "/builder/bin/bun"}, {"identity": {}}
                )
            run.assert_called_once_with(["/builder/bin/bun", "--version"])
            self.assertIn("Selected source requires Bun 1.5.0", output.getvalue())
            self.assertIn(
                "iMac builder reports Bun 1.4.5 at /builder/bin/bun", output.getvalue()
            )
            self.assertFalse((root / "worktree/.git").exists())


class PrototypeTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp_path = tempfile.mkdtemp(prefix="prototype-test-")
        self.addCleanup(shutil.rmtree, self.tmp_path)
        self.root = Path(self.tmp_path) / "source"
        self.root.mkdir()
        self.git("init", "-q")
        self.git("config", "user.name", "Prototype fixture")
        self.git("config", "user.email", "fixture@example.com")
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

    @staticmethod
    def artifact_receipt():
        build_id = "20261203T000000Z-123456abcdef"
        publisher = "Developer ID Application: Fixture (97ZYL78T5F)"
        return {
            "identity": {"build_id": build_id, "dirty": True},
            "gates": {
                "artifact_ready": True,
                "macbook_smoke": False,
                "feature_accepted": False,
            },
            "dmg_sha256": "0" * 64,
            "publisher": publisher,
        }


class SnapshotTests(PrototypeTestCase):
    def test_shared_context_sources_are_captured_and_private_profiles_are_excluded(
        self,
    ):
        repository = Path(__file__).resolve().parents[1]
        package = repository / "packages/f5-core/src"
        sources = [
            package / "contexts.ts",
            package / "contexts-bun.ts",
            *(file for file in package.glob("context*/**/*") if file.is_file()),
        ]
        self.assertGreater(len(sources), 2)
        for source in sources:
            target = self.root / source.relative_to(repository)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, target)
        private = self.root / "runtime/contexts/fixture.json"
        private.parent.mkdir(parents=True)
        private.write_text('{"apiToken":"synthetic-test-credential"}')
        self.git("add", ".")
        self.git("commit", "-qm", "shared context source fixture")
        _, unpacked, _ = self.snap()
        self.assertTrue(
            all(
                (unpacked / source.relative_to(repository)).is_file()
                for source in sources
            )
        )
        self.assertFalse((unpacked / private.relative_to(self.root)).exists())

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


class PrototypeWorkflowTests(PrototypeTestCase):
    def test_install_rejects_invalid_artifacts_before_mount_or_launch(self):
        store = Path(self.tmp_path) / "store"
        receipt = self.artifact_receipt()
        identity, _, _ = self.snap()
        build = identity["build_id"]
        directory = store / build
        directory.mkdir(parents=True)
        dmg = directory / "candidate.dmg"
        dmg.write_bytes(b"candidate fixture")
        receipt.update(
            schema=1,
            owner="xcsh prototype workflow",
            team=workflow.TEAM,
            bundle_id=workflow.BUNDLE_ID,
            identity=identity,
            dmg_sha256=support.digest(dmg),
            notarization={
                "native": "native-ticket",
                "app": "app-ticket",
                "dmg": "dmg-ticket",
            },
        )
        args = [
            "prototype_mac.py",
            "--store",
            str(store),
            "--bin-dir",
            str(Path(self.tmp_path) / "bin"),
            "--install",
            build,
        ]
        for failure, error in (
            ("checksum", "hash"),
            ("signature", "invalid signature"),
            ("notarization", "missing staple"),
        ):
            with self.subTest(failure=failure):
                atomic_json(
                    directory / "receipt.json",
                    {**receipt, "dmg_sha256": "0" * 64}
                    if failure == "checksum"
                    else receipt,
                )
                with (
                    patch.object(workflow.sys, "argv", args),
                    patch.object(workflow.sys, "platform", "darwin"),
                    patch.object(workflow, "active", return_value=False),
                    patch.object(
                        workflow,
                        "verify_signature",
                        side_effect=RuntimeError(error)
                        if failure == "signature"
                        else None,
                        return_value=receipt["publisher"],
                    ),
                    patch.object(
                        workflow, "run", side_effect=RuntimeError("missing staple")
                    ) as run,
                    patch.object(workflow, "smoke") as smoke,
                    self.assertRaisesRegex((ValueError, RuntimeError), error),
                ):
                    workflow.main()
                if failure == "notarization":
                    run.assert_called_once_with(
                        ["xcrun", "stapler", "validate", dmg.resolve()]
                    )
                else:
                    run.assert_not_called()
                smoke.assert_not_called()
                self.assertFalse((store / "selection.json").exists())
                self.assertFalse((directory / workflow.APP_NAME).exists())

    def test_stapling_failure_stops_before_disk_image_attachment(self):
        receipt = self.artifact_receipt()
        calls = []

        def failing(args, **kwargs):
            calls.append(args)
            if args[:3] == ["xcrun", "stapler", "validate"]:
                message = "Invalid stapling"
                raise RuntimeError(message)
            return b""

        with (
            patch.object(workflow, "verify_signature"),
            patch.object(workflow, "run", failing),
            self.assertRaisesRegex(RuntimeError, "stapling"),
        ):
            workflow.install(self.root, receipt, Path(self.tmp_path))
        self.assertFalse(any(args[0] == "hdiutil" for args in calls))

    def test_gatekeeper_rejection_stops_before_attachment_and_smoke(self):
        receipt = self.artifact_receipt()
        gatekeeper = [
            "spctl",
            "--assess",
            "--type",
            "open",
            "--context",
            "context:primary-signature",
            self.root / "candidate.dmg",
        ]
        with (
            patch.object(
                workflow, "verify_distribution", return_value=receipt["publisher"]
            ),
            patch.object(
                workflow, "run", side_effect=RuntimeError("Gatekeeper rejected")
            ) as run,
            patch.object(workflow, "smoke") as smoke,
            self.assertRaisesRegex(RuntimeError, "Gatekeeper rejected"),
        ):
            workflow.install(self.root, receipt, Path(self.tmp_path))
        run.assert_called_once_with(gatekeeper)
        smoke.assert_not_called()
        self.assertFalse(receipt["gates"]["macbook_smoke"])

    def test_verify_checks_the_mounted_app_without_installing_or_launching(self):
        receipt = self.artifact_receipt()
        store = Path(self.tmp_path) / "store"
        build = receipt["identity"]["build_id"]
        directory = store / build
        directory.mkdir(parents=True)
        atomic_json(directory / "receipt.json", receipt)
        original = (directory / "receipt.json").read_bytes()
        args = ["prototype_mac.py", "--store", str(store), "--verify", build]
        with (
            patch.object(workflow.sys, "argv", args),
            patch.object(workflow.sys, "platform", "darwin"),
            patch.object(
                workflow, "managed_directory", return_value=(directory, receipt)
            ),
            patch.object(
                workflow, "verify_distribution", return_value=receipt["publisher"]
            ),
            patch.object(workflow, "verify_app") as verify_app,
            patch.object(workflow, "run") as run,
            patch.object(workflow, "smoke") as smoke,
            patch.object(workflow, "launcher") as launcher,
        ):
            workflow.main()
        verify_app.assert_called_once()
        self.assertEqual(
            [call.args[0][0] for call in run.call_args_list],
            ["spctl", "hdiutil", "hdiutil"],
        )
        self.assertEqual(
            [call.args[0][1] for call in run.call_args_list],
            ["--assess", "attach", "detach"],
        )
        smoke.assert_not_called()
        launcher.assert_not_called()
        self.assertFalse((directory / workflow.APP_NAME).exists())
        self.assertFalse((store / "selection.json").exists())
        self.assertEqual((directory / "receipt.json").read_bytes(), original)

    def test_packaging_keeps_macbook_acceptance_and_selection_pending(self):
        receipt = self.artifact_receipt()
        store = Path(self.tmp_path) / "store"
        build = receipt["identity"]["build_id"]
        directory = store / build
        directory.mkdir(parents=True)
        original_selection = {"current": "previously-installed-build"}
        atomic_json(store / "selection.json", original_selection)
        (directory / "candidate.dmg").touch()
        args = [
            "prototype_mac.py",
            "--store",
            str(store),
            "--source",
            str(self.root),
            "--ssh-helper",
            str(directory / "candidate.dmg"),
        ]
        with (
            patch.object(workflow.sys, "argv", args),
            patch.object(workflow.sys, "platform", "darwin"),
            patch.object(workflow, "prepare_remote") as prepare_remote,
            patch.object(workflow, "capture_source", return_value=receipt["identity"]),
            patch.object(workflow, "retain_source", return_value=directory),
            patch.object(workflow, "compile_remote") as compile_remote,
            patch.object(workflow, "candidate_receipt", return_value=receipt),
            patch.object(
                workflow, "verify_signature", return_value=receipt["publisher"]
            ),
            patch.object(workflow, "run") as subprocess_run,
            patch.object(workflow, "install") as install,
            patch.object(workflow, "launcher") as launcher,
            patch("builtins.print") as output,
        ):
            workflow.main()
        self.assertEqual(prepare_remote.call_args.args[0].build_host, "imac")
        compile_remote.assert_called_once()
        subprocess_run.assert_called_once_with(
            ["xcrun", "stapler", "validate", directory / "candidate.dmg"]
        )
        install.assert_not_called()
        launcher.assert_not_called()
        output.assert_called_once_with(
            f"Packaged and verified the signed, notarized DMG for {build} "
            f"({receipt['publisher']}) at {directory / 'candidate.dmg'}. "
            "Run --verify for a launch-free artifact check."
        )
        self.assertEqual(
            json.loads((store / "selection.json").read_text()), original_selection
        )
        self.assertFalse(
            json.loads((directory / "receipt.json").read_text())["gates"][
                "macbook_smoke"
            ]
        )

    def test_install_without_reference_records_smoke_success(self):
        receipt = self.artifact_receipt()
        installed = self.root / workflow.APP_NAME
        installed.mkdir()
        scratch = Path(self.tmp_path)
        with (
            patch.object(
                workflow, "verify_distribution", return_value=receipt["publisher"]
            ),
            patch.object(workflow, "verify_app"),
            patch.object(workflow, "run"),
            patch.object(workflow, "smoke") as smoke,
        ):
            workflow.install(self.root, receipt, scratch)
        smoke.assert_called_once_with(
            installed / "Contents/MacOS/xcsh-darwin-arm64", receipt, scratch
        )
        self.assertTrue(
            json.loads((self.root / "receipt.json").read_text())["gates"][
                "macbook_smoke"
            ]
        )

    def test_successful_install_reports_actual_isolated_store_and_launcher(self):
        store = Path(self.tmp_path) / "custom-store"
        bin_dir = Path(self.tmp_path) / "custom-bin"
        receipt = self.artifact_receipt()
        build = receipt["identity"]["build_id"]
        directory = store / build
        directory.mkdir(parents=True)
        (directory / workflow.APP_NAME).mkdir()
        args = Namespace(
            install=build, select=None, deactivate=False, release=None, bin_dir=bin_dir
        )
        with (
            patch.object(workflow.sys, "platform", "darwin"),
            patch.object(
                workflow, "managed_directory", return_value=(directory, receipt)
            ),
            patch.object(
                workflow, "verify_distribution", return_value=receipt["publisher"]
            ),
            patch.object(workflow, "verify_app"),
            patch.object(workflow, "run"),
            patch.object(workflow, "smoke") as smoke,
            patch("sys.stdout", new_callable=io.StringIO) as output,
        ):
            workflow.manage_candidates(args, store)
        smoke.assert_called_once()
        launcher = bin_dir / "xcsh-prototype"
        self.assertTrue(workflow.owns_launcher(launcher, store))
        self.assertIn(f"Selected prototype {build} in {store}", output.getvalue())
        self.assertIn(f"Launcher: {launcher}", output.getvalue())
        self.assertEqual(
            json.loads((store / "selection.json").read_text())["current"], build
        )

    def test_canceling_smoke_at_grc_stops_launch_and_reports_identity(self):
        scratch = Path(self.tmp_path)
        receipt = self.artifact_receipt()
        installed = self.root / workflow.APP_NAME
        installed.mkdir()
        binary = installed / "Contents/MacOS/xcsh-darwin-arm64"
        commands = []

        def run_command(args, **_kwargs):
            commands.append(args)
            if args[0] == binary:
                # The operator cancels the first candidate process on seeing GRC.
                raise KeyboardInterrupt
            return b""

        with (
            patch.object(
                workflow, "verify_distribution", return_value=receipt["publisher"]
            ),
            patch.object(workflow, "verify_app"),
            patch.object(workflow, "run", side_effect=run_command),
            patch.object(workflow.sys, "stderr", new_callable=io.StringIO) as output,
            self.assertRaises(KeyboardInterrupt),
        ):
            workflow.install(self.root, receipt, scratch)
        self.assertEqual(commands[-2][:2], ["hdiutil", "detach"])
        self.assertEqual(
            [args for args in commands if args[0] == binary],
            [[binary, "--prototype-identity"]],
        )
        self.assertEqual(
            output.getvalue().splitlines(),
            [
                f"Prototype {receipt['identity']['build_id']} ({receipt['publisher']}) — Gatekeeper disk image assessment",
                f"Prototype {receipt['identity']['build_id']} ({receipt['publisher']}) — runtime smoke",
                (
                    f"Prototype smoke stopped for {receipt['identity']['build_id']} "
                    f"({receipt['publisher']}) during runtime smoke. Smoke acceptance is incomplete."
                ),
            ],
        )
        failure = json.loads((self.root / "macbook-smoke-failure.json").read_text())
        self.assertEqual(failure["build_id"], receipt["identity"]["build_id"])
        self.assertEqual(failure["publisher"], receipt["publisher"])
        self.assertEqual(failure["stage"], "runtime smoke")
        self.assertFalse(receipt["gates"]["macbook_smoke"])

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
        receipt = self.artifact_receipt()
        receipt["gates"]["macbook_smoke"] = True
        atomic_json(store / "selection.json", {"current": build_id})
        bin_dir = Path(self.tmp_path) / "bin"
        workflow.launcher(store, bin_dir)
        args = ["a b", "$(touch forbidden)", "`literal`", "quote'\"", "line\nnext"]
        for legacy in ({}, {"f5_authorization": {"reference": "legacy fixture"}}):
            with self.subTest(legacy=bool(legacy)):
                atomic_json(directory / "receipt.json", {**receipt, **legacy})
                result = json.loads(
                    subprocess.check_output(  # noqa: S603 - Owned fixture launcher.
                        [str(bin_dir / "xcsh-prototype"), *args], cwd=self.root
                    )
                )
                self.assertEqual(
                    result, {"cwd": str(self.root.resolve()), "args": args}
                )
        self.assertFalse((self.root / "forbidden").exists())

    def test_select_and_accept_legacy_receipt_without_publisher(self):
        receipt = self.artifact_receipt()
        publisher = receipt.pop("publisher")
        receipt["gates"]["macbook_smoke"] = True
        build = receipt["identity"]["build_id"]
        with (
            patch.object(
                workflow, "managed_directory", return_value=(self.root, receipt)
            ),
            patch.object(workflow, "verify_distribution", return_value=publisher),
            patch.object(workflow, "verify_app"),
        ):
            self.assertEqual(
                workflow.selected_candidate(Namespace(select=build), self.root), build
            )
            workflow.accept_feature(
                Namespace(accept_feature=build, note="Feature exercised"), self.root
            )
        saved = json.loads((self.root / "receipt.json").read_text())
        self.assertEqual(saved["publisher"], publisher)
        self.assertTrue(saved["gates"]["feature_accepted"])

    def test_deactivation_preserves_running_rollback_and_unique_source(self):
        store = Path(self.tmp_path) / "store"
        receipt = self.artifact_receipt()
        current = receipt["identity"]["build_id"]
        identity, _, source = self.snap()
        identity["dirty"] = True
        previous = identity["build_id"]
        directory = store / previous
        binary = directory / workflow.APP_NAME / "Contents/MacOS/xcsh-darwin-arm64"
        binary.parent.mkdir(parents=True)
        binary.write_text(
            "#!/usr/bin/env python3\nimport time\nprint('running', flush=True)\ntime.sleep(20)\n"
        )
        binary.chmod(0o755)
        snapshot = directory / "snapshot.tar.gz"
        source.rename(snapshot)
        atomic_json(
            directory / "retention.json",
            {"identity": identity, "owner": "xcsh prototype workflow"},
        )
        atomic_json(
            directory / "receipt.json",
            {
                **receipt,
                "identity": identity,
                "gates": {"artifact_ready": True, "macbook_smoke": True},
            },
        )
        selection = store / "selection.json"
        atomic_json(selection, {"current": current, "previous": previous})
        bin_dir = Path(self.tmp_path) / "bin"
        workflow.launcher(store, bin_dir)
        launcher = bin_dir / "xcsh-prototype"
        args = ["prototype_mac.py", "--store", str(store), "--bin-dir", str(bin_dir)]
        with subprocess.Popen(  # noqa: S603 - Owned fixture launcher.
            [str(launcher)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ, "XCSH_PROTOTYPE_BUILD_ID": previous},
        ) as running:
            try:
                assert running.stdout is not None
                self.assertEqual(running.stdout.readline(), b"running\n")
                with (
                    patch.object(workflow.sys, "argv", [*args, "--deactivate"]),
                    self.assertRaisesRegex(ValueError, "running"),
                ):
                    workflow.main()
                self.assertTrue(selection.exists())
                self.assertTrue(launcher.exists())
            finally:
                running.send_signal(signal.SIGTERM)
                running.wait(timeout=5)
        with patch.object(workflow.sys, "argv", [*args, "--deactivate"]):
            workflow.main()
            workflow.main()
        self.assertFalse(selection.exists())
        self.assertFalse(launcher.exists())
        with (
            patch.object(workflow.sys, "argv", [*args, "--release", previous]),
            self.assertRaisesRegex(ValueError, "Dirty snapshot"),
        ):
            workflow.main()
        self.assertTrue(snapshot.exists())

    def test_deactivation_preserves_unrelated_launchers(self):
        store = Path(self.tmp_path) / "store"
        other_store = Path(self.tmp_path) / "other"
        store.mkdir()
        bin_dir = Path(self.tmp_path) / "bin"
        launcher = bin_dir / "xcsh-prototype"
        workflow.launcher(other_store, bin_dir)
        other_launcher = launcher.read_bytes()
        selection = store / "selection.json"
        args = ["prototype_mac.py", "--store", str(store), "--bin-dir", str(bin_dir)]
        with patch.object(workflow.sys, "argv", [*args, "--deactivate"]):
            for contents in (other_launcher, b"unrelated user file"):
                with self.subTest(contents=contents[:20]):
                    launcher.write_bytes(contents)
                    atomic_json(selection, {})
                    workflow.main()
                    self.assertEqual(launcher.read_bytes(), contents)
                    self.assertFalse(selection.exists())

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
