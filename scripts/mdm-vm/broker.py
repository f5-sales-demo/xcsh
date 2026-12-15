#!/usr/bin/env python3
"""Fixed-command bridge from the unprivileged CI runner to a disposable macOS VM.

Install this file and qualify-clone.sh in robin's private control directory. The
sudoers rule grants xcsh-ci only this exact Python command, run as robin. CI can
provide release inputs but cannot select host commands, paths, or VM credentials.
"""

import fcntl
import hashlib
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone


VOLUME = Path("/Volumes/XCSH-CI")
UUID = "6D27805C-7A66-4303-8CE8-067D111CBE94"
TASK = VOLUME / "xcsh-mdm-5675"
CONTROL = TASK / "control"
INBOX = VOLUME / "xcsh-mdm-ci-inbox" / "current"
QUALIFIER = CONTROL / "qualify-ci-clone.sh"
GUEST_KEY = CONTROL / "guest-key"
KNOWN_HOSTS = CONTROL / "guest-known-hosts"
APPLE_TOOLS = TASK / "release" / "apple-developer"

INPUTS = {
    "release.env": 4096,
    "verify-in-guest.sh": 100_000,
    "xcsh-darwin-arm64.pkg": 1_000_000_000,
    "xcsh-darwin-arm64.provenance.json": 1_000_000,
    "bun": 200_000_000,
    "scripts/ci-verify-macos-pkg.sh": 100_000,
    "scripts/ci-macos-uat-user.sh": 100_000,
    "scripts/macos-release-provenance.ts": 200_000,
    "scripts/qmd-smoke-output.ts": 100_000,
    "scripts/validate-qmd-smoke-output.ts": 100_000,
}
META_KEYS = (
    "EXPECTED_VERSION", "BUN_VERSION", "PKG_SHA256", "PROVENANCE_SHA256", "BUN_SHA256"
)
HASH = re.compile(r"[0-9a-f]{64}\Z")
VERSION = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+\Z")
BUN_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+\Z")


def open_beneath(root: Path, relative: str) -> int:
    """Open a regular input without following any path component symlink."""
    parts = relative.split("/")
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            next_fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        result = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW, dir_fd=fd)
        if not stat.S_ISREG(os.fstat(result).st_mode):
            os.close(result)
            raise ValueError(f"Non-regular input: {relative}")
        return result
    finally:
        os.close(fd)


def copy_input(relative: str, limit: int, destination: Path) -> str:
    fd = open_beneath(INBOX, relative)
    digest = hashlib.sha256()
    try:
        if os.fstat(fd).st_size > limit:
            raise ValueError(f"Input too large: {relative}")
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with os.fdopen(fd, "rb", closefd=False) as source, destination.open("xb") as target:
            remaining = limit
            while chunk := source.read(min(1024 * 1024, remaining + 1)):
                remaining -= len(chunk)
                if remaining < 0:
                    raise ValueError(f"Input grew past limit: {relative}")
                digest.update(chunk)
                target.write(chunk)
        destination.chmod(0o700 if relative in ("bun", "verify-in-guest.sh") else 0o600)
        return digest.hexdigest()
    finally:
        os.close(fd)


def read_metadata(path: Path) -> dict[str, str]:
    lines = path.read_text(encoding="ascii").splitlines()
    if len(lines) != len(META_KEYS):
        raise ValueError("Release metadata has the wrong number of fields")
    values = {}
    for expected, line in zip(META_KEYS, lines):
        key, separator, value = line.partition("=")
        if separator != "=" or key != expected:
            raise ValueError("Release metadata field mismatch")
        values[key] = value
    if not VERSION.fullmatch(values["EXPECTED_VERSION"]):
        raise ValueError("Invalid release version")
    if not BUN_VERSION.fullmatch(values["BUN_VERSION"]):
        raise ValueError("Invalid Bun version")
    if any(not HASH.fullmatch(values[key]) for key in META_KEYS[2:]):
        raise ValueError("Invalid SHA-256 field")
    return values


def prune_evidence() -> None:
    now = datetime.now(timezone.utc)
    for directory in CONTROL.glob("qualification.*"):
        marker = directory / ".ci-broker-retain-until"
        if not directory.is_dir() or marker.is_symlink() or not marker.is_file():
            continue
        try:
            expiry = datetime.fromisoformat(marker.read_text().strip())
        except (ValueError, OSError):
            continue
        if expiry.tzinfo is not None and expiry < now:
            shutil.rmtree(directory)


def run_qualifier(bundle: Path) -> int:
    command = [
        "/bin/bash", str(QUALIFIER), str(VOLUME), UUID, str(bundle),
        str(GUEST_KEY), str(KNOWN_HOSTS),
    ]
    child = subprocess.Popen(command, start_new_session=True)

    def interrupt(signum: int, _frame: object) -> None:
        os.killpg(child.pid, signum)

    old_term = signal.signal(signal.SIGTERM, interrupt)
    old_int = signal.signal(signal.SIGINT, interrupt)
    try:
        return child.wait()
    finally:
        signal.signal(signal.SIGTERM, old_term)
        signal.signal(signal.SIGINT, old_int)


def main() -> int:
    if os.getuid() != 501 or os.geteuid() != 501:
        raise RuntimeError("The broker must run as the VM owner's robin account")
    # A caller may be inside a runner workspace that robin cannot traverse.
    os.chdir("/")
    with (CONTROL / "ci-broker.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prune_evidence()
        subprocess.run(["/bin/bash", str(CONTROL / "check-external-volume.sh"), str(VOLUME)], check=True)
        before = set(CONTROL.glob("qualification.*"))
        with tempfile.TemporaryDirectory(prefix="ci-bundle.", dir=TASK) as temp:
            bundle = Path(temp)
            hashes = {name: copy_input(name, limit, bundle / name) for name, limit in INPUTS.items()}
            metadata = read_metadata(bundle / "release.env")
            for name, field in (
                ("xcsh-darwin-arm64.pkg", "PKG_SHA256"),
                ("xcsh-darwin-arm64.provenance.json", "PROVENANCE_SHA256"),
                ("bun", "BUN_SHA256"),
            ):
                if hashes[name] != metadata[field]:
                    raise ValueError(f"SHA-256 mismatch: {name}")
            if subprocess.run([str(bundle / "bun"), "--version"], capture_output=True, text=True, check=True).stdout.strip() != metadata["BUN_VERSION"]:
                raise ValueError("Bun version mismatch")
            shutil.copytree(APPLE_TOOLS, bundle / "apple-developer", symlinks=False)
            print(f"VM qualification: {metadata['EXPECTED_VERSION']} package sha256 {metadata['PKG_SHA256']}", flush=True)
            result = run_qualifier(bundle)
        for directory in set(CONTROL.glob("qualification.*")) - before:
            if result == 0:
                shutil.rmtree(directory)
            else:
                expiry = datetime.now(timezone.utc) + timedelta(days=30)
                (directory / ".ci-broker-retain-until").write_text(expiry.isoformat() + "\n")
        return result


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"MDM VM broker failed: {error}", file=sys.stderr)
        sys.exit(1)
