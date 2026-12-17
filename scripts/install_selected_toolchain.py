#!/usr/bin/env python3
"""Install a checksum-verified Bun or Zig archive from the selected build manifest."""

import argparse
import hashlib
import importlib.util
import json
import platform
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path
from typing import Any

SPEC = importlib.util.spec_from_file_location(
    "toolchain_selection", Path(__file__).with_name("resolve_toolchains.py")
)
if SPEC is None or SPEC.loader is None:
    IMPORT_ERROR = "Could not load the toolchain selection module"
    raise ImportError(IMPORT_ERROR)
SELECTION = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SELECTION)


def target() -> str:
    """Resolve the supported native host without inferring a cross target."""
    system = {"Linux": "linux", "Darwin": "macos", "Windows": "windows"}.get(
        platform.system()
    )
    machine = {
        "x86_64": "x86_64",
        "AMD64": "x86_64",
        "aarch64": "aarch64",
        "arm64": "aarch64",
    }.get(platform.machine())
    if not system or not machine:
        msg = "Unsupported toolchain host"
        raise ValueError(msg)
    return machine + "-" + system


def archive_metadata(selection: dict[str, Any], tool: str, host: str) -> dict[str, str]:
    """Find the checksum and URL for the selected host archive."""
    if tool == "node":
        machine, system = host.split("-", 1)
        machine = "x64" if machine == "x86_64" else "arm64"
        system = (
            "darwin" if system == "macos" else "win" if system == "windows" else system
        )
        name = (
            "node-v"
            + selection["node"]
            + "-"
            + system
            + "-"
            + machine
            + (".zip" if system == "win" else ".tar.xz")
        )
        return {
            "url": "https://nodejs.org/dist/v" + selection["node"] + "/" + name,
            "sha256": selection["assets"]["nodeChecksums"][name],
        }
    if tool == "nextest":
        machine, system = host.split("-", 1)
        triplet = (
            "universal-apple-darwin"
            if system == "macos"
            else machine
            + ("-pc-windows-msvc" if system == "windows" else "-unknown-linux-gnu")
        )
        extension = ".zip" if system == "windows" else ".tar.gz"
        return selection["assets"]["nextest"][
            "cargo-nextest-" + selection["nextest"] + "-" + triplet + extension
        ]
    if tool == "zig":
        return selection["assets"]["zig"][host]
    machine, system = host.split("-", 1)
    system = "darwin" if system == "macos" else system
    machine = "x64" if machine == "x86_64" else "aarch64"
    name = "bun-" + system + "-" + machine + ".zip"
    baseline = name.removesuffix(".zip") + "-baseline.zip"
    return selection["assets"]["bun"].get(baseline, selection["assets"]["bun"][name])


def extract_verified(archive: Path, destination: Path, expected: str) -> None:
    """Verify archive bytes and extract within the task directory."""
    if hashlib.sha256(archive.read_bytes()).hexdigest() != expected:
        msg = "Tool archive checksum mismatch"
        raise ValueError(msg)
    destination.mkdir()
    if archive.name.endswith(".zip"):
        with zipfile.ZipFile(archive) as source:
            for name in source.namelist():
                path = destination / name
                if not path.resolve().is_relative_to(destination.resolve()):
                    msg = "Archive path escapes tool directory"
                    raise ValueError(msg)
            source.extractall(destination)  # noqa: S202 - every zip path is checked against the destination above.
    else:
        with tarfile.open(archive) as source:
            source.extractall(destination, filter="data")


def download_archive(url: str, destination: Path) -> None:
    """Download selected bytes with bounded retries for transient CDN failures."""
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != "https":
        msg = "Release archives require HTTPS"
        raise ValueError(msg)
    attempts = 3
    for attempt in range(attempts):
        requested_url = url
        if attempt and parsed.hostname == "github.com":
            query = urllib.parse.parse_qsl(parsed.query)
            query.append(("xcsh_retry", uuid.uuid4().hex))
            requested_url = urllib.parse.urlunsplit(
                parsed._replace(query=urllib.parse.urlencode(query))
            )
        request = urllib.request.Request(  # noqa: S310 - validated HTTPS release URL.
            requested_url,
            headers={
                "User-Agent": "xcsh-toolchain-install",
                "Cache-Control": "no-cache",
            },
        )
        try:
            with (
                urllib.request.urlopen(request, timeout=120) as response,  # noqa: S310 - validated HTTPS archive; selected checksum is verified before use.
                destination.open("wb") as output,
            ):
                shutil.copyfileobj(response, output)
        except (TimeoutError, urllib.error.URLError) as error:
            if isinstance(error, urllib.error.HTTPError):
                retryable = error.code in (429, 500, 502, 503, 504, 618)
                error.close()
            else:
                retryable = isinstance(error, TimeoutError) or isinstance(
                    error.reason, TimeoutError
                )
            if not retryable or attempt == attempts - 1:
                raise
            print(f"Tool archive download attempt {attempt + 1} failed. Retrying.")
            time.sleep(2**attempt)
        else:
            return


def install(selection: dict[str, Any], tool: str, root: Path) -> Path:
    """Reuse a verified installation or atomically promote a checked archive."""
    host = target()
    destination = root / (tool + "-" + selection[tool] + "-" + host)
    if destination.is_symlink():
        msg = "Selected-tool directory must not be a symlink"
        raise ValueError(msg)
    marker = destination / ".selection.json"
    metadata = archive_metadata(selection, tool, host)
    if marker.exists():
        receipt = json.loads(marker.read_text())
        fallback = (
            ("bin/" if tool == "node" and platform.system() != "Windows" else "")
            + ("cargo-nextest" if tool == "nextest" else tool)
            + (".exe" if platform.system() == "Windows" else "")
        )
        executable = destination / receipt.get("relativeExecutable", fallback)
        if not executable.resolve().is_relative_to(destination.resolve()):
            msg = "Selected-tool receipt escapes its installation directory"
            raise ValueError(msg)
        if (
            receipt["archiveSha256"] == metadata["sha256"]
            and executable.is_file()
            and hashlib.sha256(executable.read_bytes()).hexdigest()
            == receipt["executableSha256"]
        ):
            return executable
        msg = (
            "Existing selected-tool installation no longer matches its verified receipt"
        )
        raise ValueError(msg)
    root.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".xcsh-tool-install-", dir=root
    ) as temporary:
        scratch = Path(temporary)
        archive = scratch / Path(metadata["url"]).name
        download_archive(metadata["url"], archive)
        extracted = scratch / "extracted"
        extract_verified(archive, extracted, metadata["sha256"])
        candidates = list(extracted.glob("*"))
        if tool != "nextest" and (len(candidates) != 1 or not candidates[0].is_dir()):
            msg = "Unexpected tool archive layout"
            raise ValueError(msg)
        package = extracted if tool == "nextest" else candidates[0]
        executable_name = "cargo-nextest" if tool == "nextest" else tool
        executable = (
            package
            / ("bin" if tool == "node" and platform.system() != "Windows" else "")
            / (executable_name + (".exe" if platform.system() == "Windows" else ""))
        )
        executable.chmod(0o700)
        observed = subprocess.check_output(  # noqa: S603 - executable bytes have passed the selected release checksum.
            [str(executable), "version" if tool == "zig" else "--version"], text=True
        ).strip()
        if tool == "nextest":
            observed = observed.split()[1]
        if tool == "node":
            observed = observed.removeprefix("v")
        if observed != selection[tool]:
            msg = "Installed tool version does not match the selected release"
            raise ValueError(msg)
        if destination.exists():
            msg = "Existing tool directory has a different selection; preserve it for its owner"
            raise ValueError(msg)
        relative_executable = executable.relative_to(package)
        package.replace(destination)
    executable = destination / relative_executable
    marker.write_text(
        json.dumps(
            {
                "identity": selection["identity"],
                "archiveSha256": metadata["sha256"],
                "executable": str(executable),
                "relativeExecutable": relative_executable.as_posix(),
                "executableSha256": hashlib.sha256(executable.read_bytes()).hexdigest(),
            },
            indent=2,
        )
        + "\n"
    )
    return executable


def main() -> None:
    """Run the toolchain command using its explicit task boundaries."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tool", choices=("bun", "zig", "node", "nextest"))
    parser.add_argument("--selection", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--github-path", type=Path)
    args = parser.parse_args()
    selection = SELECTION.validate(json.loads(args.selection.read_text()))
    executable = install(selection, args.tool, args.root.resolve())
    if args.github_path:
        with args.github_path.open("a") as output:
            output.write(str(executable.parent) + "\n")
    print(executable)


if __name__ == "__main__":
    main()
