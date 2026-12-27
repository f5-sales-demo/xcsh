"""Exercise concurrent prototype build admission and slot recovery."""

# Stdlib unittest matches the repository harness.
# ruff: noqa: PT009, PT027
import json
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import prototype_worker as worker
from prototype_support import atomic_json


class BuilderSlotTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="prototype-slots-"))
        self.addCleanup(shutil.rmtree, self.home)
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
