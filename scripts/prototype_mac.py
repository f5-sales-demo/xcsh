"""Explicit local orchestrator; the MacBook never compiles or signs a candidate."""

import argparse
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
from collections.abc import Sequence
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

    def action(self, name: str, *args: str) -> bytes:
        """Invoke a worker operation within the owned remote task."""
        return self.call(
            [
                "python3",
                self.task_root() + "/prototype_worker.py",
                name,
                "--root",
                self.task_root(),
                *args,
            ]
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


def install(directory: Path, scratch: Path) -> Json:
    """Verify the distribution and installed app before running smoke checks."""
    receipt = candidate_receipt(directory)
    dmg = directory / "candidate.dmg"
    verify_signature(dmg, runtime=False)
    run(["xcrun", "stapler", "validate", dmg])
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
        installed = directory / APP_NAME
        run(["ditto", app, installed])
        verify_app(installed, receipt)
    finally:
        if attached:
            run(["hdiutil", "detach", mount])
    smoke(directory / APP_NAME / "Contents/MacOS/xcsh-darwin-arm64", receipt, scratch)
    receipt["gates"]["macbook_smoke"] = True
    receipt["macbook_smoke_at"] = time.time()
    atomic_json(directory / "receipt.json", receipt)
    return receipt


def active(directory: Path) -> bool:
    """Check for a process that still references a candidate app."""
    processes = run(["ps", "-axo", "command="]).decode()
    return str(directory / APP_NAME) in processes


def managed_directory(store: Path, build_id: str) -> tuple[Path, Json]:
    """Validate a packaged candidate inside its owned store."""
    if not re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{12}", build_id):
        _abort(ValueError, "Invalid candidate ID")
    directory = store / build_id
    if directory.is_symlink() or directory.resolve().parent != store.resolve():
        _abort(ValueError, "Candidate path escapes its store")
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
    if not re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{12}", build_id):
        _abort(ValueError, "Invalid candidate ID")
    directory = store / build_id
    if directory.is_symlink() or directory.resolve().parent != store.resolve():
        _abort(ValueError, "Candidate path escapes its store")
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
        if receipt["identity"]["dirty"] or active(directory):
            continue
        shutil.rmtree(directory)
        if directory.exists():
            _abort(RuntimeError, "Candidate cleanup failed")


def launcher(store: Path, bin_dir: Path) -> None:
    """Install an argument-preserving launcher without replacing unrelated work."""
    bin_dir.mkdir(parents=True, exist_ok=True)
    file = bin_dir / "xcsh-prototype"
    marker = "# Owned by xcsh prototype workflow"
    if file.exists() and marker not in file.read_text():
        _abort(ValueError, "Refusing to replace an unrelated xcsh-prototype launcher")
    # Python preserves cwd/argv; no shell interpolation, profile overrides, or saved argument transcripts.
    text = """#!/usr/bin/env python3
# Owned by xcsh prototype workflow
import json,os,sys
from pathlib import Path
store=Path(STORE)
build=os.environ.get("XCSH_PROTOTYPE_BUILD_ID") or json.loads((store/"selection.json").read_text())["current"]
import re
if not re.fullmatch(r"\\d{8}T\\d{6}Z-[0-9a-f]{12}",build): raise SystemExit("Invalid prototype selection")
directory=store/build
receipt=json.loads((directory/"receipt.json").read_text())
if receipt["identity"]["build_id"]!=build or not receipt["gates"]["macbook_smoke"]: raise SystemExit("Candidate has not passed MacBook installation verification")
binary=directory/"xcsh Prototype.app/Contents/MacOS/xcsh-darwin-arm64"
os.execv(str(binary),[str(binary),*sys.argv[1:]])
""".replace("STORE", repr(str(store)))
    temporary = file.with_suffix(".tmp")
    try:
        temporary.write_text(text)
        temporary.chmod(0o755)
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


def parse_arguments() -> argparse.Namespace:
    """Read workflow options and reject a missing source before creating scratch."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--source-host", default="local")
    parser.add_argument("--build-host", default="imac")
    parser.add_argument("--config", default="/Users/robin/.config/xcsh/prototype.json")
    parser.add_argument("--include", action="append", default=[])
    parser.add_argument("--capture-only", action="store_true")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument(
        "--store", type=Path, default=Path.home() / "Applications/xcsh-prototypes"
    )
    parser.add_argument("--bin-dir", type=Path, default=Path.home() / ".local/bin")
    parser.add_argument("--select")
    parser.add_argument("--accept-feature")
    parser.add_argument("--note")
    parser.add_argument("--release")
    parser.add_argument("--abandon-source", action="store_true")
    parser.add_argument(
        "--ssh-helper",
        type=Path,
        default=Path.home() / ".codex/skills/cross-host-cli/scripts/safe-ssh-exec",
    )
    args = parser.parse_args()
    if not args.source and not any(
        (args.preflight, args.select, args.release, args.accept_feature)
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
    verify_app(directory / APP_NAME, receipt)
    if not receipt["gates"]["macbook_smoke"]:
        _abort(
            ValueError,
            "Feature acceptance requires a verified MacBook candidate",
        )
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
    verify_app(directory / APP_NAME, receipt)
    if not receipt["gates"]["macbook_smoke"]:
        _abort(ValueError, "Cannot select an unverified candidate")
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
        builder.action("build", "--config", args.config)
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


def execute_build(args: argparse.Namespace, store: Path) -> str | None:
    """Coordinate capture, remote compilation and managed-MacBook acceptance."""
    if sys.platform != "darwin" and not args.capture_only:
        _abort(ValueError, "Initiate prototype installation from the managed MacBook")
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
                return None
            identity = capture_source(args, scratch, remotes)
            directory = retain_source(store, scratch, identity)
            if args.capture_only:
                print("Captured " + identity["build_id"] + ": " + str(directory))
                return None
            if builder is None:
                _abort(RuntimeError, "A build host is required for compilation")
            compile_remote(cast("Remote", builder), args, directory, scratch, identity)
            print(
                "Verifying signatures, stapling, embedded resources and helpers on the MacBook",
                flush=True,
            )
            install(directory, scratch)
            if not identity["dirty"]:
                (directory / "snapshot.tar.gz").unlink()
                (directory / "snapshot.tar.json").unlink()
            return str(identity["build_id"])
        except BaseException as error:
            preserve_failure(store, directory, identity, scratch, remotes, error)
            raise
        finally:
            cleanup_remotes(remotes, store)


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
        selection = (
            json.loads((store / "selection.json").read_text())
            if (store / "selection.json").exists()
            else {}
        )
        if args.accept_feature:
            accept_feature(args, store)
            return
        if args.release:
            release_candidate(args, store, selection)
            return
        current = (
            selected_candidate(args, store)
            if args.select
            else execute_build(args, store)
        )
        if current is None:
            return
        previous = (
            selection.get("current")
            if selection.get("current") != current
            else selection.get("previous")
        )
        selection = {"current": current, "previous": previous}
        launcher(store, args.bin_dir)
        atomic_json(store / "selection.json", selection)
        prune(store, selection)
        print(
            "Selected "
            + current
            + "; launch with "
            + str(args.bin_dir / "xcsh-prototype")
        )
        print(
            "Artifact and MacBook smoke gates passed. Feature acceptance remains to be recorded for this snapshot."
        )
    finally:
        shutil.rmtree(lock)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    try:
        main()
    except (*WORKFLOW_FAILURES, KeyboardInterrupt) as error:
        print(f"Prototype workflow: {error}", file=sys.stderr)
        sys.exit(1)
