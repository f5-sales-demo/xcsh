"""SSH worker. All scratch lives beneath a marked, owner-only task directory."""

import argparse
import contextlib
import fcntl
import hashlib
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
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import prototype_support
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
    directory_lock,
    extract_snapshot,
    notarize,
    preflight,
    private_json,
    run,
    sign,
    staple,
    unlock_keychain,
    validate_identity,
    verify_hash,
    verify_signature,
)

PathLike = Path | str
Json = dict[str, Any]
Args = Sequence[PathLike]
MAX_PARALLEL_BUILDS = 4


def builder_github_environment() -> dict[str, str]:
    """Use the builder's existing login for read-only corpus metadata requests."""
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if not token:
        executable = shutil.which("gh")
        if not executable:
            return {}
        try:
            # Token output must never pass through the retained command logger.
            result = subprocess.run(  # noqa: S603 - Resolved existing host CLI, fixed arguments, no shell.
                [executable, "auth", "token"],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            return {}
        if result.returncode != 0:
            return {}
        token = result.stdout.strip()
    if not token or any(character.isspace() for character in token):
        return {}
    return {"GITHUB_TOKEN": token}


def owned(root: Path) -> Path:
    """Validate the exact marked scratch directory before using it."""
    root = Path(root).resolve(strict=True)
    marker = json.loads((root / "owner.json").read_text())
    if (
        not root.name.startswith("xcsh-prototype-")
        or root.parent != Path(tempfile.gettempdir()).resolve()
        or marker.get("owner_uid") != os.getuid()
        or root.stat().st_uid != os.getuid()
    ):
        _abort(ValueError, "Refusing an unowned task path")
    return root


def create_task() -> str:
    """Create private scratch with an owner and release condition."""
    root = Path(tempfile.mkdtemp(prefix="xcsh-prototype-"))
    atomic_json(
        root / "owner.json",
        {
            "owner_uid": os.getuid(),
            "purpose": "xcsh prototype build/transfer scratch",
            "release_condition": "remove after orchestrator retrieves candidate or minimum failure evidence",
            "review_after": time.time() + 86400,
        },
    )
    return str(root)


@contextlib.contextmanager
def operation(root: Path) -> Iterator[None]:
    """Bind an active worker to scratch so cleanup cannot remove a live build."""
    marker = root / "worker-owner.json"
    atomic_json(marker, {"pid": os.getpid(), "started": time.time()})
    try:
        yield
    finally:
        marker.unlink(missing_ok=True)


def require_idle(root: Path) -> None:
    """Reject deletion or export while a worker or its command group is active."""
    for file, key in (
        ("worker-owner.json", "pid"),
        ("command-owner.json", "process_group"),
    ):
        if not (root / file).exists():
            continue
        pid = json.loads((root / file).read_text())[key]
        try:
            if key == "process_group":
                os.killpg(pid, 0)
            else:
                os.kill(pid, 0)
        except ProcessLookupError:
            continue
        _abort(
            RuntimeError,
            "Task still has an active worker or build process; cleanup must wait",
        )


def occupied_build_slots(slots: list[Path]) -> set[Path]:
    """Reclaim a slot only after its worker and build command group have exited."""
    occupied = set()
    for slot in slots:
        if not slot.exists():
            continue
        task = Path(json.loads(slot.read_text())["task"])
        try:
            require_idle(task)
        except RuntimeError:
            occupied.add(slot)
        else:
            slot.unlink()
    return occupied


@contextlib.contextmanager
def build_slot(root: Path) -> Iterator[None]:
    """Reserve one of four host-wide slots for the current prototype worker."""
    lock = Path.home() / "Library/Caches/xcsh-prototype/build.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    parallel_marker = lock / "parallel-v1"
    slots = [lock / f"slot-{index}.json" for index in range(1, MAX_PARALLEL_BUILDS + 1)]
    # Retain the old directory as an exclusion while any parallel worker is active.
    # Older workers use mkdir on this path and cannot join or disrupt this pool.
    with directory_lock(lock.parent, fcntl.LOCK_EX):
        try:
            lock.mkdir(mode=0o700)
        except FileExistsError:
            if not parallel_marker.is_file():
                _abort(
                    RuntimeError,
                    f"A legacy prototype build owns {lock}; inspect owner.json and its processes",
                )
        else:
            parallel_marker.touch(mode=0o600)
        occupied = occupied_build_slots(slots)
        available = [path for path in slots if path not in occupied]
        if not available:
            _abort(
                RuntimeError,
                f"All {MAX_PARALLEL_BUILDS} iMac prototype build slots are busy; retry when one finishes",
            )
        slot = available[0]
        atomic_json(
            slot, {"pid": os.getpid(), "task": str(root), "started": time.time()}
        )
    try:
        yield
    finally:
        with directory_lock(lock.parent, fcntl.LOCK_EX):
            slot.unlink()
            if not occupied_build_slots(slots):
                shutil.rmtree(lock)


def prepare_runtime(tree: Path, tooling: Path) -> None:
    """Apply only identity/update instrumentation to older selected feature branches.

    Reject unknown compiler/update entry points; never silently ship an unprotected candidate.
    The original source archive remains canonical and the receipt hashes this adapter.
    """
    for relative, tool in (
        ("packages/coding-agent/src/prototype-identity.ts", "prototype-identity.ts"),
        ("scripts/prototype-build-identity.ts", "prototype-build-identity.ts"),
    ):
        target = tree / relative
        data = (tooling / tool).read_bytes()
        if target.exists() and target.read_bytes() != data:
            _abort(
                ValueError,
                f"Selected source has customized prototype instrumentation: {relative}",
            )
        target.write_bytes(data)
    compiler = tree / "scripts/ci-release-build-binaries.ts"
    text = compiler.read_text()
    if 'from "./prototype-build-identity"' not in text:
        anchor = 'PI_COMPILED: "true"'
        if "...vertexBuildDefines(Bun.env, true)" in text:
            anchor = "...vertexBuildDefines(Bun.env, true)"
        if text.count(anchor) != 1:
            _abort(
                ValueError,
                "Selected source compiler is incompatible with prototype identity instrumentation",
            )
        text = (
            'import { prototypeBuildDefines } from "./prototype-build-identity";\n'
            + text
        )
        # Keep a script's shebang at the beginning.
        text = text.replace("\n#!/usr/bin/env bun\n", "\n")
        text = text.replace(anchor, anchor + ", ...(await prototypeBuildDefines())")
        compiler.write_text(text)
    bootstrap = tree / "packages/coding-agent/src/cli-bootstrap.ts"
    text = bootstrap.read_text()
    if 'from "./prototype-identity"' not in text:
        if 'await import("./cli")' not in text:
            _abort(
                ValueError,
                "Selected source bootstrap differs from the qualified entry point",
            )
        text = text.removeprefix("#!/usr/bin/env bun\n")
        header = """#!/usr/bin/env bun
import { getPrototypeIdentity } from "./prototype-identity";
const prototype = getPrototypeIdentity();
if (prototype && process.argv[2] === "--prototype-identity") {
    process.stdout.write(JSON.stringify(prototype) + "\\n"); process.exit(0);
}
if (prototype && process.argv[2] !== "--xcsh-native-markit-worker" && process.env.XCSH_PROTOTYPE_QUIET !== "1") {
    process.stderr.write("xcsh Prototype " + prototype.build_id + "\\n");
}
"""
        bootstrap.write_text(header + text)
    update = tree / "packages/coding-agent/src/cli/update-cli.ts"
    text = update.read_text()
    if 'from "../prototype-identity"' not in text:
        anchor = "\tdeps.stdout(chalk.dim(`Current version: ${deps.currentVersion}`));"
        if text.count(anchor) != 1:
            _abort(
                ValueError,
                "Selected source update entry point differs from the qualified contract",
            )
        guard = """\tconst prototype = getPrototypeIdentity();
\tif (prototype) {
\t\tdeps.stderr(`Prototype ${prototype.build_id} cannot self-update. Build a new prototype candidate.`);
\t\treturn 1;
\t}
"""
        text = (
            'import { getPrototypeIdentity } from "../prototype-identity";\n'
            + text.replace(anchor, guard + anchor)
        )
        update.write_text(text)


def isolate_native(file: Path, tree: Path) -> None:
    """Keep signing changes inside this build even when Bun uses cache hardlinks."""
    if not file.is_file() or not file.resolve().is_relative_to(tree.resolve()):
        _abort(ValueError, "Native payload is outside the task worktree")
    if file.stat().st_nlink > 1:
        temporary = file.with_name(file.name + ".prototype-private")
        try:
            shutil.copyfile(file, temporary)
            temporary.replace(file)
        finally:
            temporary.unlink(missing_ok=True)


@dataclass
class BuildContext:
    """Private inputs shared by the sequential iMac build stages."""

    root: Path
    tree: Path
    config: Json
    identity: Json
    env: dict[str, str]
    bun: str
    bun_version: str
    native_version: str


def prepare_build(root: Path, config: Json, source: Json) -> BuildContext:
    """Create and bootstrap the task worktree before applying build instrumentation."""
    identity = source["identity"]
    tree = root / "worktree"
    tree.mkdir()
    extract_snapshot(root / "snapshot.tar.gz", tree, identity)
    expected = json.loads((tree / "package.json").read_text())[
        "packageManager"
    ].removeprefix("bun@")
    configured_bun = Path(config.get("bun", "/opt/homebrew/bin/bun")).expanduser()
    executable = shutil.which(str(configured_bun))
    correction = (
        "Set the bun field in the iMac prototype configuration "
        f"to the absolute path of a verified Bun {expected} executable."
    )
    if executable is None:
        message = f"Selected source requires Bun {expected}; {configured_bun} is not executable. {correction}"
        raise RuntimeError(message)
    bun = str(Path(executable).resolve())
    actual = run([bun, "--version"]).decode().strip()
    print(
        f"Selected source requires Bun {expected}. iMac builder reports Bun {actual} at {bun}.",
        flush=True,
    )
    if actual != expected:
        _abort(RuntimeError, correction)
    tool_bin = root / "tool-bin"
    tool_bin.mkdir()
    for tool in ("bun", "bunx"):
        (tool_bin / tool).symlink_to(bun)
    # A task-owned native Git worktree, independent of other iMac sessions.
    run(["git", "init", "-q", tree])
    run(["git", "-C", tree, "config", "user.name", "xcsh prototype snapshot"])
    run(["git", "-C", tree, "config", "user.email", "prototype@example.com"])
    run(["git", "-C", tree, "add", "--all"])
    run(
        [
            "git",
            "-C",
            tree,
            "-c",
            "core.hooksPath=/dev/null",
            "commit",
            "-qm",
            "Captured development snapshot",
        ]
    )
    env = {
        "HOME": str(Path.home()),
        "PATH": str(tool_bin) + ":/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "TMPDIR": str(root),
        "CI": "1",
        "TARGET_PLATFORM": "darwin",
        "TARGET_ARCH": "arm64",
        "XCSH_PROTOTYPE_QUIET": "1",
        "XCSH_DOCUMENTATION_INDEX_MODE": "prebuilt",
    }
    env.update(builder_github_environment())
    run(["bash", "scripts/ci-bun-install.sh"], cwd=tree, env=env)
    prepare_runtime(tree, root)
    # Isolate candidate native extraction while preserving the normal xcsh profile/sessions.
    native_package = tree / "packages/natives/package.json"
    package = json.loads(native_package.read_text())
    package["version"] += "-prototype." + identity["build_id"].lower()
    native_package.write_text(json.dumps(package, indent=2) + "\n")
    atomic_json(root / "identity.json", identity)
    env.update(
        {
            "XCSH_BUILD_COMMIT": identity["base_commit"],
            "XCSH_BUILD_BRANCH": "prototype/" + identity["build_id"],
            "XCSH_PROTOTYPE_IDENTITY_FILE": str(root / "identity.json"),
        }
    )
    if (
        "...vertexBuildDefines(Bun.env, true)"
        in (tree / "scripts/ci-release-build-binaries.ts").read_text()
    ):
        vertex = private_json(config["vertex_file"])
        env["XCSH_VERTEX_OAUTH_CLIENT_ID"] = vertex["clientId"]
        env["XCSH_VERTEX_OAUTH_CLIENT_SECRET"] = vertex["clientSecret"]
    return BuildContext(
        root, tree, config, identity, env, bun, actual, package["version"]
    )


def build_natives(context: BuildContext) -> tuple[list[Path], str]:
    """Compile, isolate, sign and notarize both native inputs before embedding."""
    root, tree, config, env, bun = (
        context.root,
        context.tree,
        context.config,
        context.env,
        context.bun,
    )
    run([bun, "scripts/ci-build-native.ts"], cwd=tree, env=env)
    pi = tree / "packages/natives/native/pi_natives.darwin-arm64.node"
    if not pi.is_file():
        _abort(ValueError, "Source-matched ARM64 native build produced no addon")
    markit = Path(
        run(
            [
                bun,
                "-e",
                'import path from "node:path"; const sdk = Bun.resolveSync("@shiftlabs/markit", process.argv[1]); process.stdout.write(Bun.resolveSync("@shiftlabs/markit-darwin-arm64", path.dirname(sdk)))',
                str(tree / "packages/coding-agent"),
            ],
            cwd=tree,
            env=env,
        ).decode()
    )
    native_paths = [pi, markit]
    native_submission = root / "native-submission"
    native_submission.mkdir()
    for i, file in enumerate(native_paths):
        isolate_native(file, tree)
        if "arm64" not in run(["lipo", "-archs", file]).decode().split():
            _abort(ValueError, "Native payload lacks ARM64 architecture")
        sign(file, config)
        verify_signature(file)
        shutil.copyfile(file, native_submission / (f"{i}-" + file.name))
    native_zip = root / "native-submission.zip"
    run(["ditto", "-c", "-k", "--keepParent", native_submission, native_zip])
    native_ticket = notarize(native_zip, config, root / "native-notary.json")
    return native_paths, native_ticket


def compile_candidate(context: BuildContext) -> Path:
    """Reuse the resource compiler and verify its embedded candidate identity."""
    tree, config, env, bun = context.tree, context.config, context.env, context.bun
    identity = context.identity
    # Native signatures (including vendor Markit) are finalized before embedding.
    run(
        [
            bun,
            "scripts/ci-release-build-binaries.ts",
            "--platform",
            "darwin",
            "--arch",
            "arm64",
        ],
        cwd=tree,
        env=env,
    )
    binary = tree / "packages/coding-agent/binaries/xcsh-darwin-arm64"
    sign(binary, config, tree / "scripts/entitlements.plist")
    verify_signature(binary, entitlements=True)
    if json.loads(run([binary, "--prototype-identity"], env=env)) != identity:
        _abort(ValueError, "Compiled source identity differs from captured snapshot")
    return binary


def stage_python(context: BuildContext, resources: Path) -> None:
    """Stage and sign Python when the selected source ships its runtime."""
    tree = context.tree
    if (tree / "scripts/python-bundle.ts").exists():
        payload = resources / "xcsh-python"
        run(
            [context.bun, "scripts/python-bundle.ts", "darwin", "arm64", payload],
            cwd=tree,
            env=context.env,
        )
        shutil.copyfile(
            tree / "packages/coding-agent/src/ipy/one_shot_worker.py",
            payload / "worker.py",
        )
        payload.chmod(0o755)
        (payload / "python").chmod(0o755)
        for candidate in sorted((payload / "python").rglob("*")):
            if candidate.is_symlink():
                continue
            if candidate.is_dir():
                candidate.chmod(0o755)
                continue
            if not candidate.is_file():
                continue
            if b"Mach-O" in run(["/usr/bin/file", "-b", candidate]):
                sign(candidate, context.config)


def stage_app(
    context: BuildContext, binary: Path, native_paths: list[Path]
) -> tuple[Path, str]:
    """Stage and notarize the separate prototype app using the release layout."""
    root, tree, config, env, bun = (
        context.root,
        context.tree,
        context.config,
        context.env,
        context.bun,
    )
    identity = context.identity
    distribution = root / "distribution"
    app = distribution / APP_NAME
    macos, libexec = app / "Contents/MacOS", app / "Contents/libexec"
    macos.mkdir(parents=True)
    libexec.mkdir()
    shutil.copyfile(binary, macos / "xcsh-darwin-arm64")
    (macos / "xcsh-darwin-arm64").chmod(0o755)
    for file in native_paths:
        shutil.copyfile(file, libexec / file.name)
        (libexec / file.name).chmod(0o755)
    # Reuse the release plist/packaging layout; prototype identity stays distinct.
    plist = run(
        [
            bun,
            "-e",
            'import {appInfoPlist} from "./scripts/ci-release-macos-app.ts"; process.stdout.write(appInfoPlist("arm64", "1.0.0"));',
        ],
        cwd=tree,
        env=env,
    )
    info = plistlib.loads(plist)
    info.update(
        {
            "CFBundleIdentifier": BUNDLE_ID,
            "CFBundleName": "xcsh Prototype",
            "CFBundleDisplayName": "xcsh Prototype",
            "CFBundleVersion": "1.0.0",
            "XCSHPrototypeBuildID": identity["build_id"],
        }
    )
    (app / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
    resources = app / "Contents/Resources"
    resources.mkdir()
    atomic_json(resources / "prototype.json", identity)
    stage_python(context, resources)
    sign(app, config, tree / "scripts/entitlements.plist")
    run(["codesign", "--verify", "--deep", "--strict", app])
    app_zip = root / "app-submission.zip"
    run(["ditto", "-c", "-k", "--keepParent", app, app_zip])
    app_ticket = notarize(app_zip, config, root / "app-notary.json")
    staple(app)
    run(["spctl", "--assess", "--type", "execute", app])
    return app, app_ticket


def make_dmg(context: BuildContext, app: Path) -> tuple[Path, str]:
    """Create, sign, notarize and staple the prototype distribution image."""
    root, config = context.root, context.config
    distribution = app.parent
    dmg = root / "candidate.dmg"
    run(
        [
            "hdiutil",
            "create",
            "-fs",
            "HFS+",
            "-format",
            "UDZO",
            "-volname",
            "xcsh Prototype",
            "-srcfolder",
            distribution,
            dmg,
        ]
    )
    if config.get("keychain_password_file"):
        unlock_keychain(config["keychain"], config["keychain_password_file"])
    run(
        [
            "codesign",
            "--force",
            "--sign",
            config["signing_identity"],
            "--keychain",
            config["keychain"],
            "--timestamp",
            dmg,
        ]
    )
    dmg_ticket = notarize(dmg, config, root / "dmg-notary.json")
    staple(dmg)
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
    return dmg, dmg_ticket


def build(root: Path, config_path: Path) -> None:
    """Build, sign and notarize the selected source on an ARM64 Mac."""
    if sys.platform != "darwin" or os.uname().machine != "arm64":
        _abort(ValueError, "Prototype build host must be an ARM64 Mac")
    source = json.loads((root / "snapshot.tar.json").read_text())
    identity = source["identity"]
    validate_identity(identity)
    verify_hash(root / "snapshot.tar.gz", source["archive_sha256"])
    with build_slot(root):
        config = preflight(config_path, root)
        context = prepare_build(root, config, source)
        native_paths, native_ticket = build_natives(context)
        binary = compile_candidate(context)
        app, app_ticket = stage_app(context, binary, native_paths)
        dmg, dmg_ticket = make_dmg(context, app)
        records = [
            {"path": str(file.relative_to(app)), "sha256": digest(file)}
            for file in sorted(app.rglob("*"))
            if file.is_file()
        ]
        receipt = {
            "schema": 1,
            "identity": identity,
            "team": TEAM,
            "bundle_id": BUNDLE_ID,
            "dmg_sha256": digest(dmg),
            "files": records,
            "native_version": context.native_version,
            "notarization": {
                "native": native_ticket,
                "app": app_ticket,
                "dmg": dmg_ticket,
            },
            "adapter_sha256": digest(root / "prototype_worker.py"),
            "tooling_sha256": hashlib.sha256(
                canonical(
                    {
                        name: digest(root / name)
                        for name in (
                            "prototype_worker.py",
                            "prototype_support.py",
                            "prototype-identity.ts",
                            "prototype-build-identity.ts",
                        )
                    }
                )
            ).hexdigest(),
            "bun": context.bun_version,
            "gates": {
                "artifact_ready": True,
                "macbook_smoke": False,
                "feature_accepted": False,
            },
            "owner": "xcsh prototype workflow",
            "release_condition": "candidate released after supersession; dirty snapshot committed or abandoned",
        }
        atomic_json(root / "receipt.json", receipt)


def main() -> None:
    """Execute the explicitly selected workflow operation."""
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "action",
        choices=["create", "preflight", "capture", "build", "cleanup", "export"],
    )
    parser.add_argument("--root")
    parser.add_argument(
        "--config", default=str(Path.home() / ".config/xcsh/prototype.json")
    )
    parser.add_argument("--source")
    parser.add_argument("--include", action="append", default=[])
    parser.add_argument("--kind", choices=["source", "results"], default="results")
    args = parser.parse_args()
    if args.action == "create":
        print(create_task())
        return
    root = owned(args.root)
    prototype_support.EVIDENCE_ROOT = root
    if args.action == "cleanup":
        require_idle(root)
        shutil.rmtree(root)
        if root.exists():
            _abort(RuntimeError, "Task cleanup failed")
    elif args.action == "preflight":
        with operation(root):
            preflight(args.config, root)
        print("Signing access and notarization credentials verified")
    elif args.action == "capture":
        with operation(root):
            print(
                json.dumps(capture(args.source, root / "snapshot.tar.gz", args.include))
            )
    elif args.action == "build":
        with operation(root):
            build(root, args.config)
        print("Signed and stapled candidate ready")
    elif args.action == "export":
        require_idle(root)
        with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
            names = (
                ("snapshot.tar.gz", "snapshot.tar.json")
                if args.kind == "source"
                else (
                    "candidate.dmg",
                    "receipt.json",
                    "native-notary.json",
                    "app-notary.json",
                    "dmg-notary.json",
                    "failure.private.log",
                )
            )
            for name in names:
                if (root / name).is_file():
                    archive.add(root / name, arcname=name, recursive=False)


if __name__ == "__main__":
    for shutdown_signal in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(
            shutdown_signal, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt())
        )
    try:
        main()
    except (*WORKFLOW_FAILURES, KeyboardInterrupt) as error:
        print(f"Prototype worker: {error}", file=sys.stderr)
        sys.exit(1)
