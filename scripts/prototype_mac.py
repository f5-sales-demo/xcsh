"""Explicit local orchestrator; the MacBook never compiles or signs a candidate."""

import argparse
import fcntl
import io
import json
import os
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any, BinaryIO, cast

from prototype_support import (
    APP_NAME,
    BUNDLE_ID,
    TEAM,
    WORKFLOW_FAILURES,
    _abort,
    atomic_json,
    canonical,
    capture,
    digest,
    run,
    validate_identity,
    verify_hash,
    verify_signature,
)

PathLike = Path | str
Json = dict[str, Any]
Args = Sequence[PathLike]

SCRIPT_DIR = Path(__file__).resolve().parent
LAUNCHER_MARKER = "# Owned by xcsh prototype workflow"
TOOL_FILES = {
    "prototype_support.py",
    "prototype_worker.py",
    "prototype-build-identity.ts",
    "prototype-identity.ts",
}
EXPORT_FILES = {
    "candidate.dmg",
    "receipt.json",
    "snapshot.tar.gz",
    "snapshot.tar.json",
    "native-notary.json",
    "app-notary.json",
    "dmg-notary.json",
    "failure.private.log",
}


class Remote:
    """Transport exact commands and task-owned artifacts over SSH."""

    def __init__(self, host: str, helper: Path) -> None:
        """Initialize the requested SSH route and transport helper."""
        self.host, self.helper = host, helper
        self.root: str | None = None

    def task_root(self) -> str:
        """Require a started task before transporting task artifacts."""
        if self.root is None:
            _abort(RuntimeError, "Remote task has not been started")
        return cast("str", self.root)

    def call(
        self,
        args: Args,
        input_data: bytes | None = None,
        stdout: BinaryIO | None = None,
    ) -> bytes:
        """Transport an exact argument array through the SSH helper."""
        command = [str(self.helper), "--host", self.host]
        if input_data is not None:
            command.append("--stdin")
        command += ["--", *map(str, args)]
        result = subprocess.run(  # noqa: S603 - Exact argv through the verified SSH helper.
            command,
            input=input_data,
            stdout=stdout or subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        if result.returncode:
            # Worker errors do not include credentials, environment, or build output.
            _abort(
                RuntimeError,
                result.stderr.decode(errors="replace").strip()
                or f"SSH worker failed (exit {result.returncode})",
            )
        return result.stdout or b""

    def start(self) -> None:
        """Create and populate a marked remote task directory."""
        code = (SCRIPT_DIR / "prototype_worker.py").read_text()
        support = (SCRIPT_DIR / "prototype_support.py").read_text()
        # Creation needs only the stdlib support, loaded from the supplied code into a private module.
        bootstrap = (
            'import sys,types; m=types.ModuleType("prototype_support"); sys.modules[m.__name__]=m; exec('
            + repr(support)
            + ",m.__dict__); exec("
            + repr(code)
            + ',{"__name__":"__main__"})'
        )
        self.root = self.call(["python3", "-c", bootstrap, "create"]).decode().strip()
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w") as archive:
            for name in sorted(TOOL_FILES):
                source = (
                    SCRIPT_DIR / name
                    if name != "prototype-identity.ts"
                    else SCRIPT_DIR.parent
                    / "packages/coding-agent/src/prototype-identity.ts"
                )
                data = source.read_bytes()
                info = tarfile.TarInfo(name)
                info.size, info.mode = len(data), 0o600
                archive.addfile(info, io.BytesIO(data))
        self.upload(payload.getvalue(), TOOL_FILES)

    def upload(self, data: bytes, allowed: set[str]) -> None:
        """Upload only the named regular files into remote scratch."""
        code = """import io,sys,tarfile
from pathlib import Path
root=Path(sys.argv[1]); allowed=set(sys.argv[2:])
with tarfile.open(fileobj=io.BytesIO(sys.stdin.buffer.read()),mode="r:") as archive:
 members=archive.getmembers()
 if len(members)!=len(allowed) or any(not m.isfile() or m.name not in allowed for m in members) or len({m.name for m in members})!=len(members): raise ValueError("Unsafe task payload")
 archive.extractall(root,members=members,filter="data")
"""
        self.call(
            ["python3", "-c", code, self.task_root(), *sorted(allowed)], input_data=data
        )

    def action(self, name: str, *args: str, stdout: BinaryIO | None = None) -> bytes:
        """Invoke a worker operation within the owned remote task."""
        return self.call(
            [
                "python3",
                self.task_root() + "/prototype_worker.py",
                name,
                "--root",
                self.task_root(),
                *args,
            ],
            stdout=stdout,
        )

    def export(self, target: Path, kind: str = "results") -> None:
        """Retrieve only the requested source or build result files."""
        with Path(target).open("wb") as stream:
            self.call(
                [
                    "python3",
                    self.task_root() + "/prototype_worker.py",
                    "export",
                    "--root",
                    self.task_root(),
                    "--kind",
                    kind,
                ],
                stdout=stream,
            )

    def cleanup(self) -> None:
        """Remove the remote task after all worker commands have exited."""
        if self.root:
            self.action("cleanup")
            self.root = None


def unpack_export(archive_path: Path, target: Path) -> None:
    """Validate and unpack an exported candidate into task-owned scratch."""
    with tarfile.open(archive_path, "r:") as archive:
        members = archive.getmembers()
        if any(not m.isfile() or m.name not in EXPORT_FILES for m in members) or len(
            {m.name for m in members}
        ) != len(members):
            _abort(ValueError, "Unsafe exported candidate")
        archive.extractall(target, members=members, filter="data")


def candidate_receipt(directory: Path) -> Json:
    """Require complete artifact provenance and the transferred DMG hash."""
    receipt = json.loads((directory / "receipt.json").read_text())
    validate_identity(receipt["identity"])
    if (
        receipt.get("schema") != 1
        or receipt.get("team") != TEAM
        or receipt.get("bundle_id") != BUNDLE_ID
        or receipt.get("gates", {}).get("artifact_ready") is not True
        or not all(
            isinstance(receipt.get("notarization", {}).get(k), str)
            and receipt["notarization"][k]
            for k in ("native", "app", "dmg")
        )
    ):
        _abort(ValueError, "Incomplete prototype receipt")
    verify_hash(directory / "candidate.dmg", receipt["dmg_sha256"])
    return receipt


def report_stage(receipt: Json, stage: str) -> None:
    """Emit the candidate identity before a command can trigger device enforcement."""
    print(
        f"Prototype {receipt['identity']['build_id']} ({receipt['publisher']}) — {stage}",
        file=sys.stderr,
        flush=True,
    )


def verify_app(app: Path, receipt: Json) -> None:
    """Verify the sealed app and every file against its receipt."""
    expected = {r["path"]: r["sha256"] for r in receipt["files"]}
    actual = {str(file.relative_to(app)) for file in app.rglob("*") if file.is_file()}
    if (
        actual != set(expected)
        or len(expected) != len(receipt["files"])
        or any(file.is_symlink() for file in app.rglob("*"))
    ):
        _abort(ValueError, "App payload differs from receipt")
    for name, checksum in expected.items():
        verify_hash(app / name, checksum)
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    if (
        info.get("CFBundleIdentifier") != BUNDLE_ID
        or info.get("XCSHPrototypeBuildID") != receipt["identity"]["build_id"]
    ):
        _abort(ValueError, "Prototype app identity mismatch")
    run(["codesign", "--verify", "--deep", "--strict", app])
    verify_signature(app, entitlements=True)
    verify_signature(app / "Contents/MacOS/xcsh-darwin-arm64", entitlements=True)
    for file in (app / "Contents/libexec").iterdir():
        verify_signature(file)
    run(["xcrun", "stapler", "validate", app])
    report_stage(receipt, "Gatekeeper app assessment")
    run(["spctl", "--assess", "--type", "execute", app])


def smoke(binary: Path, receipt: Json, scratch: Path) -> None:
    """Exercise compiled resources, embedded natives and the native helper."""
    env = os.environ.copy()
    env.update(
        {
            "HOME": str(scratch),
            "TMPDIR": str(scratch),
            "XCSH_PROTOTYPE_QUIET": "1",
            "PI_CONFIG_DIR": str(scratch / "config"),
            "PI_CODING_AGENT_DIR": str(scratch / "agent"),
            "XDG_DATA_HOME": str(scratch / "data"),
            "XDG_STATE_HOME": str(scratch / "state"),
            "XDG_CACHE_HOME": str(scratch / "cache"),
        }
    )
    if (
        json.loads(run([binary, "--prototype-identity"], env=env))
        != receipt["identity"]
    ):
        _abort(ValueError, "Installed compiled identity mismatch")
    run([binary, "--version"], env=env)
    if (binary.parents[1] / "Resources/xcsh-python/worker.py").is_file():
        run([binary, "--xcsh-python-smoke"], env=env)
    for key, sentinel in (
        ("XCSH_SMOKE_TEST_SPECS", None),
        ("XCSH_SMOKE_TEST_QMD", "XCSH_QMD_SMOKE_OK"),
        (
            "XCSH_SMOKE_TEST_TERRAFORM_DOCUMENTATION",
            "XCSH_TERRAFORM_DOCUMENTATION_SMOKE_OK",
        ),
    ):
        result = run([binary], env={**env, key: "1"}).decode()
        if sentinel and sentinel not in result:
            _abort(ValueError, f"Compiled resource smoke failed: {key}")
    run([binary, "office", "manifest"], env=env)
    update = subprocess.run(  # noqa: S603 - The verified candidate, without a shell.
        [binary, "self-update", "--force"], env=env, capture_output=True, check=False
    )
    if update.returncode != 1 or b"cannot self-update" not in update.stderr:
        _abort(ValueError, "Candidate executable self-update guard failed")
    # Exercise the compiled native helper, without Bun or developer dependencies on the MacBook.
    document = scratch / "native-helper.html"
    document.write_text(
        "<html><body><h1>Prototype native helper acceptance</h1></body></html>"
    )
    result = json.loads(
        run(
            [binary, "--xcsh-native-markit-worker"],
            env=env,
            input_data=canonical({"operation": "file", "path": str(document)}),
        )
    )
    if "Prototype native helper acceptance" not in result.get("markdown", ""):
        _abort(
            ValueError, "Compiled native helper did not convert the synthetic document"
        )
    # The normal prototype path loads the embedded pi addon. Verify its extracted signed bytes.
    native_hashes = {
        r["sha256"]
        for r in receipt["files"]
        if r["path"].startswith("Contents/libexec/")
    }
    addons = list((scratch / ".xcsh/natives").rglob("pi_natives*.node"))
    if not addons or any(digest(file) not in native_hashes for file in addons):
        _abort(ValueError, "Embedded native payload does not match the signed sidecar")
    for file in addons:
        verify_signature(file)


def verify_distribution(dmg: Path) -> str:
    """Check the signed, stapled DMG without attaching it or opening the app."""
    publisher = verify_signature(dmg, runtime=False)
    run(["xcrun", "stapler", "validate", dmg])
    return publisher


def set_verified_publisher(directory: Path, receipt: Json) -> None:
    """Bind the verified distribution publisher, including on older receipts."""
    publisher = verify_distribution(directory / "candidate.dmg")
    if receipt.get("publisher") not in (None, publisher):
        _abort(ValueError, "Distribution publisher differs from the artifact receipt")
    receipt["publisher"] = publisher


@contextmanager
def mounted_candidate(directory: Path, receipt: Json, scratch: Path) -> Iterator[Path]:
    """Assess the signed image, then verify its mounted app without executing it."""
    set_verified_publisher(directory, receipt)
    dmg = directory / "candidate.dmg"
    report_stage(receipt, "Gatekeeper disk image assessment")
    run(
        [
            "spctl",
            "--assess",
            "--type",
            "open",
            "--context",
            "context:primary-signature",
            dmg,
        ]
    )
    mount = scratch / "mount"
    mount.mkdir()
    attached = False
    try:
        run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg])
        attached = True
        app = mount / APP_NAME
        verify_app(app, receipt)
        yield app
    finally:
        if attached:
            run(["hdiutil", "detach", mount])


def verify_candidate(directory: Path, receipt: Json) -> None:
    """Verify the sealed artifact without installing or launching the candidate."""
    with (
        tempfile.TemporaryDirectory(prefix="xcsh-prototype-verify-") as temporary,
        mounted_candidate(directory, receipt, Path(temporary)),
    ):
        pass
    print(
        f"Verified artifact {receipt['identity']['build_id']} ({receipt['publisher']}). "
        "Checksum, signatures, notarization staples, and Gatekeeper assessments passed."
    )


def install(directory: Path, receipt: Json, scratch: Path) -> None:
    """Verify the distribution and installed app before running smoke checks."""
    with mounted_candidate(directory, receipt, scratch) as app:
        installed = directory / APP_NAME
        if installed.exists():
            verify_app(installed, receipt)
        else:
            with tempfile.TemporaryDirectory(
                prefix=".install-", dir=directory
            ) as local:
                staged = Path(local) / APP_NAME
                run(["ditto", app, staged])
                verify_app(staged, receipt)
                staged.rename(installed)
    stage = "runtime smoke"
    report_stage(receipt, stage)
    try:
        smoke(
            directory / APP_NAME / "Contents/MacOS/xcsh-darwin-arm64", receipt, scratch
        )
    except (*WORKFLOW_FAILURES, KeyboardInterrupt) as error:
        atomic_json(
            directory / "macbook-smoke-failure.json",
            {
                "build_id": receipt["identity"]["build_id"],
                "publisher": receipt["publisher"],
                "stage": stage,
                "error": str(error) or type(error).__name__,
                "release_condition": "remove after successful smoke or candidate release",
            },
        )
        print(
            f"Prototype smoke stopped for {receipt['identity']['build_id']} ({receipt['publisher']}) "
            f"during {stage}. Smoke acceptance is incomplete.",
            file=sys.stderr,
            flush=True,
        )
        raise
    receipt["gates"]["macbook_smoke"] = True
    receipt["macbook_smoke_at"] = time.time()
    atomic_json(directory / "receipt.json", receipt)
    (directory / "macbook-smoke-failure.json").unlink(missing_ok=True)


@contextmanager
def directory_lock(directory: Path, operation: int) -> Iterator[None]:
    """Lock a directory without creating or deleting lock files."""
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        fcntl.flock(descriptor, operation)
        yield
    finally:
        os.close(descriptor)


def active(directory: Path) -> bool:
    """Check launcher-held locks and processes started directly or by old launchers."""
    try:
        with directory_lock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB):
            pass
    except BlockingIOError:
        return True
    except FileNotFoundError:
        pass
    processes = run(["ps", "-ww", "-axo", "command="]).decode()
    return str(directory / APP_NAME) + "/" in processes


def candidate_path(store: Path, build_id: str) -> Path:
    """Return the path for a validated build ID within its store."""
    if not re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{12}", build_id):
        _abort(ValueError, "Invalid candidate ID")
    directory = store / build_id
    if directory.is_symlink() or directory.resolve().parent != store.resolve():
        _abort(ValueError, "Candidate path escapes its store")
    return directory


def managed_directory(store: Path, build_id: str) -> tuple[Path, Json]:
    """Validate a packaged candidate inside its owned store."""
    directory = candidate_path(store, build_id)
    receipt = candidate_receipt(directory)
    if (
        receipt["identity"]["build_id"] != build_id
        or receipt.get("owner") != "xcsh prototype workflow"
        or directory.is_symlink()
    ):
        _abort(ValueError, "Candidate is not owned by this workflow")
    return directory, receipt


def retained_directory(store: Path, build_id: str) -> tuple[Path, Json]:
    """Permit release of captured or failed candidates that never reached packaging."""
    directory = candidate_path(store, build_id)
    manifest = json.loads((directory / "retention.json").read_text())
    validate_identity(manifest["identity"])
    if (
        manifest["identity"]["build_id"] != build_id
        or manifest.get("owner") != "xcsh prototype workflow"
    ):
        _abort(ValueError, "Candidate retention is not owned by this workflow")
    return directory, manifest


def prune(store: Path, selection: Json) -> None:
    """Remove superseded clean candidates that have no active processes."""
    for file in store.iterdir():
        if not file.is_dir() or file.name in {
            selection.get("current"),
            selection.get("previous"),
        }:
            continue
        try:
            directory, receipt = managed_directory(store, file.name)
        except (ValueError, KeyError, OSError):
            continue
        if (
            receipt["identity"]["dirty"]
            or not receipt["gates"]["macbook_smoke"]
            or active(directory)
        ):
            continue
        shutil.rmtree(directory)
        if directory.exists():
            _abort(RuntimeError, "Candidate cleanup failed")


def owns_launcher(file: Path, store: Path) -> bool:
    """Recognize launchers generated for this store, including older launchers."""
    if file.is_symlink() or not file.is_file():
        return False
    lines = file.read_text(errors="replace").splitlines()
    return (
        lines[:2] == ["#!/usr/bin/env python3", LAUNCHER_MARKER]
        and f"store=Path({str(store.resolve())!r})" in lines
    )


def launcher(store: Path, bin_dir: Path) -> None:
    """Install an argument-preserving launcher without replacing unrelated work."""
    bin_dir.mkdir(parents=True, exist_ok=True)
    file = bin_dir / "xcsh-prototype"
    if (file.exists() or file.is_symlink()) and not owns_launcher(file, store):
        _abort(ValueError, "Refusing to replace an unrelated xcsh-prototype launcher")
    header = f"#!/usr/bin/env python3\n{LAUNCHER_MARKER}\n"
    # Keep the candidate lock across exec. The store lock closes on exec, so
    # management can proceed while a different candidate is in use.
    text = """import fcntl
import json
import os
import re
import sys
from pathlib import Path

store=Path(STORE)
store_fd = os.open(store, os.O_RDONLY)
fcntl.flock(store_fd, fcntl.LOCK_SH)
selection_file = store / "selection.json"
if not selection_file.exists():
    raise SystemExit("No active xcsh prototype selection")
selection = json.loads(selection_file.read_text())
build = os.environ.get("XCSH_PROTOTYPE_BUILD_ID") or selection.get("current")
if not isinstance(build, str) or not re.fullmatch(r"\\d{8}T\\d{6}Z-[0-9a-f]{12}", build):
    raise SystemExit("Invalid prototype selection")
directory = store / build
if directory.is_symlink():
    raise SystemExit("Candidate path escapes its store")
receipt = json.loads((directory / "receipt.json").read_text())
gates = receipt["gates"]
if (receipt["identity"]["build_id"] != build or gates.get("artifact_ready") is not True
    or gates.get("macbook_smoke") is not True):
    raise SystemExit(f"Prototype launch blocked for {build}. Installation verification is incomplete.")

candidate_fd = os.open(directory, os.O_RDONLY)
fcntl.flock(candidate_fd, fcntl.LOCK_SH)
os.set_inheritable(candidate_fd, True)
binary = directory / "xcsh Prototype.app/Contents/MacOS/xcsh-darwin-arm64"
publisher = receipt.get("publisher", "publisher unavailable in legacy receipt")
print(f"Prototype {build} ({publisher}) — launcher execution", file=sys.stderr, flush=True)
os.execv(str(binary), [str(binary), *sys.argv[1:]])
""".replace("STORE", repr(str(store.resolve())))
    with tempfile.TemporaryDirectory(prefix=".launcher-", dir=bin_dir) as scratch:
        temporary = Path(scratch) / file.name
        temporary.write_text(header + text)
        temporary.chmod(0o755)
        temporary.replace(file)


def deactivate(store: Path, bin_dir: Path, selection: Json) -> None:
    """Clear the selection once the selected and rollback candidates are idle."""
    for key in ("current", "previous"):
        build_id = selection.get(key)
        if build_id and active(candidate_path(store, build_id)):
            _abort(
                ValueError, f"Cannot deactivate while candidate {build_id} is running"
            )
    (store / "selection.json").unlink(missing_ok=True)
    file = bin_dir / "xcsh-prototype"
    if owns_launcher(file, store):
        file.unlink()
    print("Prototype selection deactivated")


def parse_arguments() -> argparse.Namespace:
    """Read workflow options and reject a missing source before creating scratch."""
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--source-host", default="local")
    parser.add_argument("--build-host", default="imac")
    parser.add_argument("--config", default="~/.config/xcsh/prototype.json")
    parser.add_argument("--include", action="append", default=[])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--capture-only", action="store_true")
    mode.add_argument("--preflight", action="store_true")
    parser.add_argument(
        "--store", type=Path, default=Path.home() / "Applications/xcsh-prototypes"
    )
    parser.add_argument("--bin-dir", type=Path, default=Path.home() / ".local/bin")
    mode.add_argument("--verify", metavar="BUILD_ID")
    mode.add_argument("--install", metavar="BUILD_ID")
    mode.add_argument("--select")
    mode.add_argument("--accept-feature")
    parser.add_argument("--note")
    mode.add_argument("--deactivate", action="store_true")
    mode.add_argument("--release", metavar="BUILD_ID")
    parser.add_argument("--abandon-source", action="store_true")
    parser.add_argument(
        "--ssh-helper",
        type=Path,
        default=Path.home() / ".codex/skills/cross-host-cli/scripts/safe-ssh-exec",
    )
    args = parser.parse_args()
    args.bin_dir = args.bin_dir.expanduser().resolve()
    if not args.source and not any(
        (
            args.preflight,
            args.select,
            args.release,
            args.accept_feature,
            args.deactivate,
            args.verify,
            args.install,
        )
    ):
        parser.error("--source is required")
    return args


def accept_feature(args: argparse.Namespace, store: Path) -> None:
    """Bind an explicit feature assertion to the verified installed candidate."""
    if not args.note:
        _abort(
            ValueError,
            "--accept-feature requires --note describing the observed feature and acceptance",
        )
    directory, receipt = managed_directory(store, args.accept_feature)
    if receipt["gates"]["macbook_smoke"] is not True:
        _abort(
            ValueError,
            "Feature acceptance requires a verified candidate that passed macOS smoke checks",
        )
    if not receipt.get("publisher"):
        set_verified_publisher(directory, receipt)
    verify_app(directory / APP_NAME, receipt)
    receipt["gates"]["feature_accepted"] = True
    receipt["feature_acceptance"] = {
        "identity": receipt["identity"],
        "note": args.note,
        "at": time.time(),
        "actor": "owner assertion",
    }
    atomic_json(directory / "receipt.json", receipt)
    print("Feature acceptance recorded for " + args.accept_feature)


def release_candidate(args: argparse.Namespace, store: Path, selection: Json) -> None:
    """Release only unselected, idle candidates and explicitly abandoned dirty source."""
    directory, receipt = retained_directory(store, args.release)
    if args.release in (
        selection.get("current"),
        selection.get("previous"),
    ) or active(directory):
        _abort(
            ValueError,
            "Cannot release a selected, rollback, or running candidate",
        )
    if receipt["identity"]["dirty"] and not args.abandon_source:
        _abort(
            ValueError,
            "Dirty snapshot retention requires explicit --abandon-source before release",
        )
    shutil.rmtree(directory)
    if directory.exists():
        _abort(RuntimeError, "Release cleanup failed")
    print("Released " + args.release)


def selected_candidate(args: argparse.Namespace, store: Path) -> str:
    """Revalidate a candidate before selecting it for launch."""
    directory, receipt = managed_directory(store, args.select)
    if receipt["gates"]["macbook_smoke"] is not True:
        _abort(ValueError, "Cannot select an unverified candidate")
    if not receipt.get("publisher"):
        set_verified_publisher(directory, receipt)
        atomic_json(directory / "receipt.json", receipt)
    verify_app(directory / APP_NAME, receipt)
    return str(args.select)


def prepare_remote(
    args: argparse.Namespace, store: Path, remotes: list[Remote]
) -> Remote:
    """Require real signing and notarization access before source capture."""
    builder = Remote(args.build_host, args.ssh_helper)
    remotes.append(builder)
    builder.start()
    print("Verifying iMac signing and notarization access", flush=True)
    builder.action("preflight", "--config", args.config)
    for name in ("preflight-failure.json", "preflight-failure.private.log"):
        (store / name).unlink(missing_ok=True)
    return builder


def capture_source(
    args: argparse.Namespace, scratch: Path, remotes: list[Remote]
) -> Json:
    """Capture local or SSH source and verify its transferred identity and hash."""
    if args.source_host == "local":
        identity = capture(args.source, scratch / "snapshot.tar.gz", args.include)
    else:
        source = Remote(args.source_host, args.ssh_helper)
        remotes.append(source)
        source.start()
        flags = [arg for name in args.include for arg in ("--include", name)]
        identity = json.loads(
            source.action("capture", "--source", str(args.source), *flags)
        )
        source.export(scratch / "source-export.tar", "source")
        unpack_export(scratch / "source-export.tar", scratch)
    validate_identity(identity)
    source_manifest = json.loads((scratch / "snapshot.tar.json").read_text())
    if source_manifest["identity"] != identity:
        _abort(
            ValueError,
            "Transferred source identity differs from capture",
        )
    verify_hash(scratch / "snapshot.tar.gz", source_manifest["archive_sha256"])
    return identity


def retain_source(store: Path, scratch: Path, identity: Json) -> Path:
    """Move the single canonical source archive into its retained candidate directory."""
    directory = store / identity["build_id"]
    directory.mkdir(mode=0o700)
    for name in ("snapshot.tar.gz", "snapshot.tar.json"):
        shutil.move(scratch / name, directory / name)
    atomic_json(
        directory / "retention.json",
        {
            "owner": "xcsh prototype workflow",
            "identity": identity,
            "purpose": "canonical selected source and candidate/failure evidence",
            "release_condition": "dirty source committed or explicitly abandoned; failed clean candidate reviewed and released",
        },
    )
    return directory


def compile_remote(
    builder: Remote,
    args: argparse.Namespace,
    directory: Path,
    scratch: Path,
    identity: Json,
) -> None:
    """Build on the iMac and retrieve the candidate or minimum original failure evidence."""
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w") as archive:
        for name in ("snapshot.tar.gz", "snapshot.tar.json"):
            archive.add(directory / name, arcname=name, recursive=False)
    builder.upload(payload.getvalue(), {"snapshot.tar.gz", "snapshot.tar.json"})
    print(
        "Building and notarizing " + identity["build_id"] + " on " + args.build_host,
        flush=True,
    )
    try:
        builder.action("build", "--config", args.config, stdout=sys.stdout.buffer)
    finally:
        builder.export(scratch / "build-export.tar")
        unpack_export(scratch / "build-export.tar", scratch)
        # Keep the original canonical source, never replace it with an exported duplicate.
        for name in EXPORT_FILES - {
            "snapshot.tar.gz",
            "snapshot.tar.json",
        }:
            if (scratch / name).exists():
                shutil.move(scratch / name, directory / name)
    candidate_receipt(directory)


def preserve_failure(
    store: Path,
    directory: Path | None,
    identity: Json | None,
    scratch: Path,
    remotes: list[Remote],
    error: BaseException,
) -> None:
    """Keep the original failure and any failure to retrieve its remote evidence."""
    if directory:
        atomic_json(
            directory / "failure.json",
            {
                "identity": identity,
                "error": str(error),
                "at": time.time(),
                "release_condition": "failure reviewed; dirty source committed or explicitly abandoned",
            },
        )
    elif remotes:
        atomic_json(
            store / "preflight-failure.json",
            {
                "owner": "xcsh prototype workflow",
                "error": str(error),
                "at": time.time(),
                "release_condition": "remove when headless preflight succeeds or prototype setup is retired",
            },
        )
        try:
            remotes[0].export(scratch / "preflight-export.tar")
            unpack_export(scratch / "preflight-export.tar", scratch)
            if (scratch / "failure.private.log").exists():
                shutil.move(
                    scratch / "failure.private.log",
                    store / "preflight-failure.private.log",
                )
        except WORKFLOW_FAILURES as export_error:
            record = json.loads((store / "preflight-failure.json").read_text())
            record["evidence_export_error"] = str(export_error)
            atomic_json(store / "preflight-failure.json", record)


def cleanup_remotes(remotes: list[Remote], store: Path) -> None:
    """Verify remote task release and retain references for any unfinished cleanup."""
    failures = []
    for remote in reversed(remotes):
        try:
            remote.cleanup()
        except WORKFLOW_FAILURES as error:
            failures.append(
                {
                    "host": remote.host,
                    "task": remote.root,
                    "error": str(error),
                }
            )
    if failures:
        atomic_json(store / "cleanup-pending.json", failures)
        _abort(
            RuntimeError,
            "Remote cleanup incomplete; see cleanup-pending.json",
        )


def execute_build(args: argparse.Namespace, store: Path) -> None:
    """Coordinate capture, remote compilation and verification of the sealed DMG."""
    if sys.platform != "darwin" and not args.capture_only:
        _abort(ValueError, "Initiate prototype packaging from a Mac")
    if not args.ssh_helper.is_file():
        _abort(
            ValueError,
            "Install the cross-host-cli skill and verify parity on each SSH host",
        )
    remotes: list[Remote] = []
    directory: Path | None = None
    identity: Json | None = None
    with tempfile.TemporaryDirectory(prefix="xcsh-prototype-local-") as temporary:
        scratch = Path(temporary)
        try:
            builder = (
                None if args.capture_only else prepare_remote(args, store, remotes)
            )
            if args.preflight:
                print("Headless signing and notarization preflight passed")
                return
            identity = capture_source(args, scratch, remotes)
            directory = retain_source(store, scratch, identity)
            if args.capture_only:
                print("Captured " + identity["build_id"] + ": " + str(directory))
                return
            if builder is None:
                _abort(RuntimeError, "A build host is required for compilation")
            compile_remote(cast("Remote", builder), args, directory, scratch, identity)
            receipt = candidate_receipt(directory)
            publisher = verify_distribution(directory / "candidate.dmg")
            receipt["publisher"] = publisher
            atomic_json(directory / "receipt.json", receipt)
            if not identity["dirty"]:
                (directory / "snapshot.tar.gz").unlink()
                (directory / "snapshot.tar.json").unlink()
            print(
                f"Packaged and verified the signed, notarized DMG for {identity['build_id']} "
                f"({publisher}) at {directory / 'candidate.dmg'}. "
                "Run --verify for a launch-free artifact check."
            )
        except BaseException as error:
            preserve_failure(store, directory, identity, scratch, remotes, error)
            raise
        finally:
            cleanup_remotes(remotes, store)


def manage_candidates(args: argparse.Namespace, store: Path) -> None:
    """Serialize selection changes with launcher startup."""
    with directory_lock(store, fcntl.LOCK_EX):
        selection_file = store / "selection.json"
        selection = (
            json.loads(selection_file.read_text()) if selection_file.exists() else {}
        )
        if args.deactivate:
            deactivate(store, args.bin_dir, selection)
            return
        if args.release:
            release_candidate(args, store, selection)
            return
        file = args.bin_dir / "xcsh-prototype"
        if (file.exists() or file.is_symlink()) and not owns_launcher(file, store):
            _abort(
                ValueError, "Refusing to replace an unrelated xcsh-prototype launcher"
            )
        if args.install:
            current = args.install
            directory, receipt = managed_directory(store, current)
            if sys.platform != "darwin":
                _abort(ValueError, "Candidate installation requires macOS")
            if active(directory):
                _abort(ValueError, "Stop the running candidate before reinstalling")
            # Invalidate old acceptance before replacing or exercising an installed app.
            receipt["gates"]["macbook_smoke"] = False
            receipt["gates"]["feature_accepted"] = False
            receipt.pop("macbook_smoke_at", None)
            receipt.pop("feature_acceptance", None)
            atomic_json(directory / "receipt.json", receipt)
            with tempfile.TemporaryDirectory(
                prefix="xcsh-prototype-install-"
            ) as temporary:
                install(directory, receipt, Path(temporary))
        else:
            current = selected_candidate(args, store)
        previous = (
            selection.get("current")
            if selection.get("current") != current
            else selection.get("previous")
        )
        selection = {"current": current, "previous": previous}
        launcher(store, args.bin_dir)
        atomic_json(store / "selection.json", selection)
        prune(store, selection)
        print(f"Selected prototype {current} in {store}")
        print(f"Launcher: {args.bin_dir / 'xcsh-prototype'}")
        print(
            "Artifact and macOS smoke gates passed. Record feature acceptance after testing the intended change."
        )


def main() -> None:
    """Serialize store operations and select only verified candidate artifacts."""
    args = parse_arguments()
    os.umask(0o077)
    store = args.store.expanduser().resolve()
    store.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock = store / ".workflow.lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        _abort(
            RuntimeError,
            "Another local prototype invocation owns .workflow.lock; inspect its owner and processes",
        )
    try:
        atomic_json(
            lock / "owner.json",
            {"pid": os.getpid(), "owner": "xcsh prototype workflow"},
        )
        if args.accept_feature:
            accept_feature(args, store)
        elif args.verify:
            if sys.platform != "darwin":
                _abort(ValueError, "Candidate verification requires macOS")
            verify_candidate(*managed_directory(store, args.verify))
        elif args.install or args.select or args.deactivate or args.release:
            manage_candidates(args, store)
        else:
            execute_build(args, store)
    finally:
        shutil.rmtree(lock)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    try:
        main()
    except (*WORKFLOW_FAILURES, KeyboardInterrupt) as error:
        print(
            f"Prototype workflow: {str(error) or type(error).__name__}", file=sys.stderr
        )
        sys.exit(1)
