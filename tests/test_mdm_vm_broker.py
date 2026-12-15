"""Protect the CI-to-VM input boundary from path substitution and metadata code."""

import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest


BROKER_PATH = Path(__file__).resolve().parents[1] / "scripts/mdm-vm/broker.py"
SPEC = importlib.util.spec_from_file_location("mdm_vm_broker", BROKER_PATH)
assert SPEC is not None and SPEC.loader is not None
broker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(broker)


class BrokerInputsTest(unittest.TestCase):
    def test_stage_uses_only_the_pinned_local_forced_command_key(self):
        stage = (BROKER_PATH.parent / "stage-and-verify.sh").read_text()
        self.assertIn("-F /dev/null", stage)
        self.assertIn("-o StrictHostKeyChecking=yes", stage)
        self.assertIn("-o HostKeyAlgorithms=ssh-ed25519", stage)
        self.assertIn("-o HostKeyAlias=xcsh-mdm-local", stage)
        self.assertIn("robin@127.0.0.1 /usr/bin/true", stage)
        self.assertNotIn("/usr/bin/sudo", stage)

    def test_copies_a_regular_file_and_rejects_symlinks_and_oversize_input(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            inbox = root / "inbox"
            inbox.mkdir()
            (inbox / "scripts").mkdir()
            (inbox / "scripts/input.sh").write_bytes(b"expected content")
            (inbox / "linked-file").symlink_to(inbox / "scripts/input.sh")
            (inbox / "linked-directory").symlink_to(inbox / "scripts", target_is_directory=True)
            original = broker.INBOX
            broker.INBOX = inbox
            try:
                digest = broker.copy_input("scripts/input.sh", 100, root / "copied.sh")
                self.assertEqual(digest, hashlib.sha256(b"expected content").hexdigest())
                self.assertEqual((root / "copied.sh").read_bytes(), b"expected content")
                with self.assertRaises(OSError):
                    broker.open_beneath(inbox, "linked-file")
                with self.assertRaises(OSError):
                    broker.open_beneath(inbox, "linked-directory/input.sh")
                with self.assertRaises(ValueError):
                    broker.copy_input("scripts/input.sh", 4, root / "too-small.sh")
            finally:
                broker.INBOX = original

    def test_rejects_release_metadata_with_extra_shell_code(self):
        with tempfile.TemporaryDirectory() as temporary:
            metadata = Path(temporary) / "release.env"
            lines = [
                "EXPECTED_VERSION=v26.6.2",
                "BUN_VERSION=1.4.5",
                "PKG_SHA256=" + "a" * 64,
                "PROVENANCE_SHA256=" + "b" * 64,
                "BUN_SHA256=" + "c" * 64,
            ]
            metadata.write_text("\n".join(lines) + "\n")
            self.assertEqual(broker.read_metadata(metadata)["EXPECTED_VERSION"], "v26.6.2")
            metadata.write_text("\n".join(lines + ["BUN_VERSION=$(touch /tmp/unsafe)"]) + "\n")
            with self.assertRaises(ValueError):
                broker.read_metadata(metadata)
            metadata.write_text("\n".join(lines).replace("v26.6.2", "v26.6.2;false") + "\n")
            with self.assertRaises(ValueError):
                broker.read_metadata(metadata)


if __name__ == "__main__":
    unittest.main()
