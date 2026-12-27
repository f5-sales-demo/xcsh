"""Private, content-addressed source capture and verified prototype operations.

Only the explicitly invoked prototype workflow imports this stdlib-only module.
"""

import contextlib
import ctypes
import fcntl
import hashlib
import io
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import tarfile
import time
import uuid
from collections.abc import Iterator, Sequence
from pathlib import Path, PurePosixPath
from typing import Any, NoReturn

PathLike = Path | str
Json = dict[str, Any]
Args = Sequence[PathLike]

TEAM = "97ZYL78T5F"
BUNDLE_ID = "com.f5.xcsh.prototype"
APP_NAME = "xcsh Prototype.app"
EVIDENCE_ROOT: Path | None = None
WORKFLOW_FAILURES = (
    OSError,
    RuntimeError,
    ValueError,
    LookupError,
    TypeError,
    subprocess.SubprocessError,
)
BLOCKED_PARTS = {
    ".git",
    "node_modules",
    "target",
    "dist",
    "binaries",
    "coverage",
    "__pycache__",
    ".xcsh",
    ".pi",
    ".cache",
    ".worktrees",
    ".task-evidence",
    ".task-prototype",
    "sessions",
    "credentials",
    "contexts",
    "backups",
    "downloads",
}
BLOCKED_SUFFIXES = {
    ".pem",
    ".p12",
    ".pfx",
    ".key",
    ".keychain",
    ".keychain-db",
    ".node",
    ".dylib",
    ".so",
    ".exe",
    ".log",
}
SOURCE_SUFFIXES = {
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".cjs",
    ".mjs",
    ".rs",
    ".toml",
    ".json",
    ".md",
    ".sh",
    ".py",
    ".plist",
    ".h",
    ".c",
    ".cpp",
    ".css",
    ".html",
    ".yaml",
    ".yml",
}


def _abort(error_type: type[Exception], message: str) -> NoReturn:
    """Raise a sanitized operation failure without exposing command internals."""
    raise error_type(message) from None


def run(
    argv: Args,
    *,
    cwd: PathLike | None = None,
    env: dict[str, str] | None = None,
    capture_output: bool = True,
    input_data: bytes | None = None,
    timeout: float = 3600,
) -> bytes:
    """Execute an argument array and retain minimum private failure output."""
    with subprocess.Popen(  # noqa: S603 - Trusted argv, no shell or credential arguments.
        [str(arg) for arg in argv],
        cwd=cwd,
        env=env,
        stdin=subprocess.PIPE if input_data is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE if capture_output else None,
        stderr=subprocess.PIPE if capture_output else None,
        start_new_session=True,
    ) as process:
        owner = Path(EVIDENCE_ROOT) / "command-owner.json" if EVIDENCE_ROOT else None
        try:
            if owner:
                atomic_json(
                    owner, {"owner_pid": os.getpid(), "process_group": process.pid}
                )
            stdout, stderr = process.communicate(input_data, timeout=timeout)
        except BaseException:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGTERM)
            try:
                stdout, stderr = process.communicate(timeout=10)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                stdout, stderr = process.communicate()
            if EVIDENCE_ROOT and capture_output:
                file = Path(EVIDENCE_ROOT) / "failure.private.log"
                with open(
                    file, "wb", opener=lambda p, f: os.open(p, f, 0o600)
                ) as stream:
                    stream.write((stdout or b"") + b"\n" + (stderr or b""))
            raise
        finally:
            if owner:
                owner.unlink(missing_ok=True)
        if process.returncode:
            if EVIDENCE_ROOT and capture_output:
                file = Path(EVIDENCE_ROOT) / "failure.private.log"
                with open(
                    file, "wb", opener=lambda p, f: os.open(p, f, 0o600)
                ) as stream:
                    stream.write((stdout or b"") + b"\n" + (stderr or b""))
            # Do not echo environment, arbitrary command arguments or licensed build output.
            _abort(
                RuntimeError,
                f"{Path(str(argv[0])).name} failed (exit {process.returncode})",
            )
        return (stdout or b"") if capture_output else b""


def canonical(value: Any) -> bytes:
    """Encode stable JSON for source identity and helper requests."""
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode()


def digest(file: PathLike) -> str:
    """Compute a file checksum without retaining its contents."""
    with Path(file).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def verify_hash(file: PathLike, expected: str) -> None:
    """Require the file to match its expected SHA-256 digest."""
    if not re.fullmatch(r"[0-9a-f]{64}", expected) or digest(file) != expected:
        _abort(ValueError, f"Transfer/content hash mismatch: {Path(file).name}")


def atomic_json(file: PathLike, value: Any) -> None:
    """Replace an owner-only JSON record atomically."""
    file = Path(file)
    temporary = file.with_name(file.name + ".tmp-" + uuid.uuid4().hex)
    try:
        with open(temporary, "x", opener=lambda p, f: os.open(p, f, 0o600)) as stream:
            json.dump(value, stream, indent=2, sort_keys=True)
            stream.write("\n")
        temporary.replace(file)
    finally:
        temporary.unlink(missing_ok=True)


@contextlib.contextmanager
def directory_lock(directory: Path, operation: int) -> Iterator[None]:
    """Lock a directory without creating or deleting lock files."""
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        fcntl.flock(descriptor, operation)
        yield
    finally:
        os.close(descriptor)


def allowed(name: str) -> bool:
    """Check whether a relative path belongs in a source snapshot."""
    p = PurePosixPath(name)
    return (
        bool(name)
        and not p.is_absolute()
        and str(p) == name
        and not any(
            part in BLOCKED_PARTS or part in {"..", "."} or part.startswith(".task-")
            for part in p.parts
        )
        and not any(part == ".env" or part.startswith(".env.") for part in p.parts)
        and p.suffix.lower() not in BLOCKED_SUFFIXES
        and p.name
        not in {
            "auth.json",
            "vertex-build.json",
            "prototype.json",
            "knowledge-cache.json",
        }
    )


def git(root: PathLike, *args: str) -> bytes:
    """Read Git metadata from the selected source worktree."""
    return run(["git", "-C", root, *args])


def scan(root: PathLike, selected: Sequence[str]) -> Json:
    """Read source files and metadata while detecting concurrent changes."""
    root = Path(root).resolve(strict=True)
    if git(root, "rev-parse", "--show-toplevel").decode().strip() != str(root):
        _abort(ValueError, "Source must be the worktree root")
    base = git(root, "rev-parse", "HEAD").decode().strip()
    index = git(root, "ls-files", "--stage", "-z")
    tracked = [
        os.fsdecode(item.split(b"\t", 1)[1]) for item in index.split(b"\0") if item
    ]
    if any(
        item.split(b"\t", 1)[0].startswith(b"160000 ")
        for item in index.split(b"\0")
        if item
    ):
        _abort(
            ValueError,
            "Submodule source requires explicit materialization; refusing an incomplete snapshot",
        )
    for name in selected:
        if (
            not allowed(name)
            or PurePosixPath(name).suffix.lower() not in SOURCE_SUFFIXES
        ):
            _abort(ValueError, f"Unsafe or non-source untracked selection: {name}")
        if name in tracked:
            _abort(ValueError, f"--include requires an untracked source file: {name}")
        ignored = subprocess.run(  # noqa: S603 - Literal Git executable and exact source arguments.
            ["/usr/bin/git", "-C", str(root), "check-ignore", "--", name],
            stdout=subprocess.DEVNULL,
            check=False,
        )
        if ignored.returncode not in (0, 1) or ignored.returncode == 0:
            _abort(ValueError, f"Ignored source cannot be selected: {name}")
        if not (root / name).exists():
            _abort(ValueError, f"Selected source is missing: {name}")
    files = []
    for name in sorted(set(tracked + list(selected))):
        if not allowed(name):
            continue
        file = root / name
        # Reject every symlink, including ancestors, rather than copying outside the source boundary.
        relative = Path(name)
        if any(
            (root / Path(*relative.parts[:i])).is_symlink()
            for i in range(1, len(relative.parts) + 1)
        ):
            _abort(ValueError, f"Symlink source is not supported: {name}")
        try:
            before = file.stat()
        except FileNotFoundError:
            continue  # Tracked working-tree deletion.
        if not stat.S_ISREG(before.st_mode):
            _abort(ValueError, f"Non-regular source: {name}")
        checksum = digest(file)
        after = file.stat()
        if (before.st_ino, before.st_size, before.st_mtime_ns, before.st_mode) != (
            after.st_ino,
            after.st_size,
            after.st_mtime_ns,
            after.st_mode,
        ):
            _abort(ValueError, "Source changed during capture")
        files.append(
            {
                "path": name,
                "sha256": checksum,
                "size": after.st_size,
                "mode": 0o755 if after.st_mode & 0o111 else 0o644,
            }
        )
    status = git(root, "status", "--porcelain=v1", "-z", "--untracked-files=no")
    return {
        "base_commit": base,
        "index_sha256": hashlib.sha256(index).hexdigest(),
        "dirty": bool(status or selected),
        "files": files,
    }


def capture(root: PathLike, output: PathLike, selected: Sequence[str]) -> Json:
    """Create a consistent filtered source archive and retention manifest."""
    root, output = Path(root), Path(output)
    before = scan(root, selected)
    manifest = before["files"]
    identity = {
        "schema": 1,
        "base_commit": before["base_commit"],
        "dirty": before["dirty"],
        "snapshot_sha256": hashlib.sha256(canonical(manifest)).hexdigest(),
        "build_id": time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
        + "-"
        + uuid.uuid4().hex[:12],
    }
    try:
        with tarfile.open(output, "w:gz") as archive:
            for record in manifest:
                data = (root / record["path"]).read_bytes()
                if hashlib.sha256(data).hexdigest() != record["sha256"]:
                    _abort(ValueError, "Source changed during capture")
                info = tarfile.TarInfo(record["path"])
                info.size, info.mode, info.mtime = len(data), record["mode"], 0
                archive.addfile(info, io.BytesIO(data))
        if scan(root, selected) != before:
            _abort(ValueError, "Source changed during capture")
        atomic_json(
            output.with_suffix(".json"),
            {
                "identity": identity,
                "files": manifest,
                "archive_sha256": digest(output),
                "owner": "xcsh prototype workflow",
                "release_condition": "dirty source committed or explicitly abandoned; otherwise candidate released",
            },
        )
    except BaseException:
        output.unlink(missing_ok=True)
        output.with_suffix(".json").unlink(missing_ok=True)
        raise
    return identity


def validate_identity(identity: Json) -> None:
    """Reject malformed candidate identity and unsafe build identifiers."""
    if (
        identity.get("schema") != 1
        or not isinstance(identity.get("dirty"), bool)
        or not re.fullmatch(r"[0-9a-f]{40,64}", identity.get("base_commit", ""))
        or not re.fullmatch(r"[0-9a-f]{64}", identity.get("snapshot_sha256", ""))
        or not re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{12}", identity.get("build_id", ""))
    ):
        _abort(ValueError, "Invalid prototype identity")


def extract_snapshot(archive_path: PathLike, target: PathLike, identity: Json) -> None:
    """Validate archive paths and contents before extracting source."""
    validate_identity(identity)
    target = Path(target)
    records, names = [], set()
    with tarfile.open(archive_path, "r:gz") as archive:
        # Preflight all headers before creating any source files.
        members = archive.getmembers()
        for member in members:
            if (
                not member.isfile()
                or not allowed(member.name)
                or member.name in names
                or member.mode not in (0o644, 0o755)
            ):
                _abort(ValueError, "Unsafe snapshot archive")
            names.add(member.name)
        for member in members:
            stream = archive.extractfile(member)
            if stream is None:
                _abort(ValueError, "Snapshot member has no regular file contents")
            with stream:
                data = stream.read()
            records.append(
                {
                    "path": member.name,
                    "sha256": hashlib.sha256(data).hexdigest(),
                    "size": len(data),
                    "mode": member.mode,
                }
            )
        if (
            hashlib.sha256(
                canonical(sorted(records, key=lambda r: r["path"]))
            ).hexdigest()
            != identity["snapshot_sha256"]
        ):
            _abort(ValueError, "Snapshot content hash mismatch")
        archive.extractall(target, members=members, filter="data")


def require_accepted(result: Json) -> str:
    """Require final notarization acceptance and return its ticket."""
    if (
        result.get("status") != "Accepted"
        or not isinstance(result.get("id"), str)
        or not result["id"]
    ):
        _abort(ValueError, "Notarization did not reach Accepted")
    return result["id"]


def private_json(file: PathLike) -> Json:
    """Read an owner-only configuration without exposing its contents."""
    file = Path(file).expanduser()
    st = file.stat()
    if (
        file.is_symlink()
        or st.st_uid != os.getuid()
        or st.st_mode & 0o077
        or not stat.S_ISREG(st.st_mode)
    ):
        _abort(
            ValueError,
            "Private configuration must be an owner-only regular file (chmod 600)",
        )
    return json.loads(file.read_text())


def unlock_keychain(keychain: PathLike, password_file: PathLike) -> None:
    """Keep an optional dedicated-keychain password out of command arguments and logs."""
    file = Path(password_file).expanduser()
    # Check owner/mode without decoding the password as JSON.
    st = file.stat()
    if (
        file.is_symlink()
        or st.st_uid != os.getuid()
        or st.st_mode & 0o077
        or not stat.S_ISREG(st.st_mode)
    ):
        _abort(ValueError, "Keychain password file must be owner-only (chmod 600)")
    password = file.read_bytes().rstrip(b"\r\n")
    if not password:
        _abort(ValueError, "Empty keychain password")
    security = ctypes.CDLL("/System/Library/Frameworks/Security.framework/Security")
    core = ctypes.CDLL(
        "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation"
    )
    handle = ctypes.c_void_p()
    security.SecKeychainOpen.argtypes = [
        ctypes.c_char_p,
        ctypes.POINTER(ctypes.c_void_p),
    ]
    security.SecKeychainUnlock.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_char_p,
        ctypes.c_bool,
    ]
    core.CFRelease.argtypes = [ctypes.c_void_p]
    status = security.SecKeychainOpen(os.fsencode(keychain), ctypes.byref(handle))
    if status:
        _abort(RuntimeError, f"Signing keychain open failed (OSStatus {status})")
    try:
        status = security.SecKeychainUnlock(handle, len(password), password, True)
        if status:
            _abort(RuntimeError, f"Signing keychain unlock failed (OSStatus {status})")
    finally:
        core.CFRelease(handle)


def sign(file: PathLike, config: Json, entitlements: PathLike | None = None) -> None:
    """Sign a payload using the selected keychain and runtime policy."""
    if config.get("keychain_password_file"):
        unlock_keychain(config["keychain"], config["keychain_password_file"])
    args = [
        "codesign",
        "--force",
        "--sign",
        config["signing_identity"],
        "--keychain",
        config["keychain"],
        "--options",
        "runtime",
        "--timestamp",
    ]
    if entitlements:
        args += ["--entitlements", entitlements]
    run([*args, file], timeout=45)
    run(["codesign", "--verify", "--strict", file])


def verify_signature(
    file: PathLike, entitlements: bool = False, runtime: bool = True
) -> str:
    """Require the expected signing team, timestamp and entitlements and return the publisher."""
    run(["codesign", "--verify", "--strict", file])
    result = subprocess.run(  # noqa: S603 - Read-only inspection of the selected payload.
        ["/usr/bin/codesign", "--display", "--verbose=4", str(file)],
        capture_output=True,
        check=True,
    )
    details = (result.stdout + result.stderr).decode()
    publisher = re.search(
        r"^Authority=(Developer ID Application: .+)$", details, re.MULTILINE
    )
    if (
        f"TeamIdentifier={TEAM}" not in details
        or publisher is None
        or not re.search(
            r"^Timestamp=(?!none\s*$).+", details, re.MULTILINE | re.IGNORECASE
        )
        or (runtime and not re.search(r"flags=0x[0-9a-f]+\([^)]*runtime", details))
    ):
        _abort(ValueError, "Prototype signature policy failed")
    if runtime:
        result = subprocess.run(  # noqa: S603 - Read-only inspection of the selected payload.
            ["/usr/bin/codesign", "--display", "--entitlements", ":-", str(file)],
            capture_output=True,
            check=True,
        )
        keys = sorted(
            re.findall(r"<key>([^<]+)</key>", (result.stdout + result.stderr).decode())
        )
        expected = (
            sorted(
                [
                    "com.apple.security.cs.allow-jit",
                    "com.apple.security.cs.allow-unsigned-executable-memory",
                ]
            )
            if entitlements
            else []
        )
        if keys != expected:
            _abort(ValueError, "Prototype signature entitlements differ from policy")
    return publisher.group(1)


def notarize(file: PathLike, config: Json, evidence: PathLike) -> str:
    """Submit a payload and retain the final notarization response."""
    if config.get("keychain_password_file"):
        unlock_keychain(config["keychain"], config["keychain_password_file"])
    result = json.loads(
        run(
            [
                "xcrun",
                "notarytool",
                "submit",
                file,
                "--keychain-profile",
                config["notary_profile"],
                "--keychain",
                config["keychain"],
                "--wait",
                "--output-format",
                "json",
            ]
        )
    )
    atomic_json(evidence, result)
    return require_accepted(result)


def staple(file: PathLike) -> None:
    """Staple the notarization ticket and verify it."""
    run(["xcrun", "stapler", "staple", file])
    run(["xcrun", "stapler", "validate", file])


def preflight(config_file: PathLike, scratch: PathLike) -> Json:
    """Validate private inputs and exercise real signing and notarization access."""
    config = private_json(config_file)
    for key in ("signing_identity", "keychain", "notary_profile", "vertex_file"):
        if not isinstance(config.get(key), str) or not config[key]:
            _abort(ValueError, f"Private prototype configuration requires {key}")
    config["keychain"] = str(Path(config["keychain"]).expanduser().resolve(strict=True))
    if (
        "Developer ID Application:" not in config["signing_identity"]
        or f"({TEAM})" not in config["signing_identity"]
    ):
        _abort(
            ValueError,
            "Prototype requires the configured Developer ID Application team",
        )
    if config.get("keychain_password_file"):
        unlock_keychain(config["keychain"], config["keychain_password_file"])
    vertex = private_json(config["vertex_file"])
    if not all(
        isinstance(vertex.get(k), str) and vertex[k].strip()
        for k in ("clientId", "clientSecret")
    ):
        _abort(ValueError, "Licensed Vertex input file is incomplete")
    # A real signing operation proves ACL access; identity enumeration does not.
    probe = Path(scratch) / "signing-probe"
    shutil.copyfile("/usr/bin/true", probe)
    sign(probe, config)
    verify_signature(probe)
    run(
        [
            "xcrun",
            "notarytool",
            "history",
            "--keychain-profile",
            config["notary_profile"],
            "--keychain",
            config["keychain"],
            "--output-format",
            "json",
        ]
    )
    config["vertex"] = vertex
    return config
