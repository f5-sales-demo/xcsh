"""Fixed-command bridge from the unprivileged CI runner to a disposable macOS VM.

Install this file and qualify-clone.sh in robin's private control directory. A
restricted localhost SSH key forces this exact command in robin's login context.
CI can provide release inputs but cannot select host commands, paths, or VM
credentials.
"""

import fcntl
import hashlib
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

# The iMac system interpreter is Python 3.9.
UTC = timezone.utc  # noqa: UP017
VM_OWNER_UID = 501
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
    "verify-in-guest.sh": 100_000,
    "bun": 200_000_000,
    "scripts/ci-verify-macos-pkg.sh": 100_000,
    "scripts/ci-macos-uat-user.sh": 100_000,
    "scripts/macos-release-provenance.ts": 200_000,
    "scripts/qmd-smoke-output.ts": 100_000,
    "scripts/validate-qmd-smoke-output.ts": 100_000,
}
META_KEYS = (
    "EXPECTED_VERSION",
    "BUN_VERSION",
    "PKG_SHA256",
    "PROVENANCE_SHA256",
    "BUN_SHA256",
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
            next_fd = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd
            )
            os.close(fd)
            fd = next_fd
        result = os.open(
            parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd
        )
        if not stat.S_ISREG(os.fstat(result).st_mode):
            os.close(result)
            message = f"Non-regular input: {relative}"
            raise ValueError(message)
        return result
    finally:
        os.close(fd)


def copy_input(relative: str, limit: int, destination: Path) -> str:
    """Copy a bounded regular file and record its SHA-256."""
    fd = open_beneath(INBOX, relative)
    digest = hashlib.sha256()
    try:
        if os.fstat(fd).st_size > limit:
            message = f"Input too large: {relative}"
            raise ValueError(message)
        destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with (
            os.fdopen(fd, "rb", closefd=False) as source,
            destination.open("xb") as target,
        ):
            remaining = limit
            while chunk := source.read(min(1024 * 1024, remaining + 1)):
                remaining -= len(chunk)
                if remaining < 0:
                    message = f"Input grew past limit: {relative}"
                    raise ValueError(message)
                digest.update(chunk)
                target.write(chunk)
        destination.chmod(0o700 if relative in ("bun", "verify-in-guest.sh") else 0o600)
        return digest.hexdigest()
    finally:
        os.close(fd)


def read_metadata(path: Path) -> dict[str, str]:
    """Parse the exact release fields without executing the input."""
    lines = path.read_text(encoding="ascii").splitlines()
    keys = (*META_KEYS, "RELEASE_ARCH") if len(lines) > len(META_KEYS) else META_KEYS
    if len(lines) != len(keys):
        message = "Release metadata has the wrong number of fields"
        raise ValueError(message)
    values = {}
    for expected, line in zip(keys, lines):  # noqa: B905
        key, separator, value = line.partition("=")
        if separator != "=" or key != expected:
            message = "Release metadata field mismatch"
            raise ValueError(message)
        values[key] = value
    if not VERSION.fullmatch(values["EXPECTED_VERSION"]):
        message = "Invalid release version"
        raise ValueError(message)
    if not BUN_VERSION.fullmatch(values["BUN_VERSION"]):
        message = "Invalid Bun version"
        raise ValueError(message)
    if any(not HASH.fullmatch(values[key]) for key in META_KEYS[2:]):
        message = "Invalid SHA-256 field"
        raise ValueError(message)
    architecture = values.setdefault("RELEASE_ARCH", "arm64")
    if architecture not in {"arm64", "x64"}:
        message = "Invalid release architecture"
        raise ValueError(message)
    return values


def prune_evidence() -> None:
    """Remove expired receipts created for failed CI runs."""
    now = datetime.now(UTC)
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
    """Run the trusted guest controller in an isolated process group."""
    command = [
        "/bin/bash",
        str(QUALIFIER),
        str(VOLUME),
        UUID,
        str(bundle),
        str(GUEST_KEY),
        str(KNOWN_HOSTS),
    ]
    with subprocess.Popen(command, start_new_session=True) as child:  # noqa: S603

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
    """Validate the fixed CI inbox and qualify its package in a fresh guest."""
    if os.getuid() != VM_OWNER_UID or os.geteuid() != VM_OWNER_UID:
        message = "The broker must run as the VM owner's robin account"
        raise RuntimeError(message)
    # A caller may be inside a runner workspace that robin cannot traverse.
    os.chdir("/")
    with (CONTROL / "ci-broker.lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        prune_evidence()
        subprocess.run(  # noqa: S603
            ["/bin/bash", str(CONTROL / "check-external-volume.sh"), str(VOLUME)],
            check=True,
        )
        before = set(CONTROL.glob("qualification.*"))
        with tempfile.TemporaryDirectory(prefix="ci-bundle.", dir=TASK) as temp:
            bundle = Path(temp)
            metadata_path = bundle / "release.env"
            copy_input("release.env", 4096, metadata_path)
            metadata = read_metadata(metadata_path)
            artifact = f"xcsh-darwin-{metadata['RELEASE_ARCH']}"
            package = f"{artifact}.pkg"
            provenance = f"{artifact}.provenance.json"
            inputs = INPUTS | {package: 1_000_000_000, provenance: 1_000_000}
            hashes = {
                name: copy_input(name, limit, bundle / name)
                for name, limit in inputs.items()
            }
            for name, field in (
                (package, "PKG_SHA256"),
                (provenance, "PROVENANCE_SHA256"),
                ("bun", "BUN_SHA256"),
            ):
                if hashes[name] != metadata[field]:
                    message = f"SHA-256 mismatch: {name}"
                    raise ValueError(message)
            # Only the guest may execute files supplied by the CI job.
            shutil.copytree(APPLE_TOOLS, bundle / "apple-developer", symlinks=False)
            expected_version = metadata["EXPECTED_VERSION"]
            package_sha = metadata["PKG_SHA256"]
            print(
                f"VM qualification: {expected_version} package sha256 {package_sha}",
                flush=True,
            )
            result = run_qualifier(bundle)
        for directory in set(CONTROL.glob("qualification.*")) - before:
            if result == 0:
                shutil.rmtree(directory)
            else:
                expiry = datetime.now(UTC) + timedelta(days=30)
                retention = directory / ".ci-broker-retain-until"
                retention.write_text(expiry.isoformat() + "\n")
        return result


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"MDM VM broker failed: {error}", file=sys.stderr)
        sys.exit(1)
