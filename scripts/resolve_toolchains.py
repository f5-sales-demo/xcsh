#!/usr/bin/env python3
"""Resolve stable build tools once and reuse the immutable selection for a run."""

import argparse
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

STABLE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")
GITHUB_RATE_LIMIT_STATUS = 403
PROJECT_PACKAGE_JSON = Path(__file__).resolve().parents[1] / "package.json"
PROJECT_NODE_VERSION = PROJECT_PACKAGE_JSON.with_name(".node-version")
BUN_RELEASE_TAG_PATH = re.compile(
    r"/repos/oven-sh/bun/releases/tags/bun-v[0-9]+\.[0-9]+\.[0-9]+"
)
MAX_REQUEST_ATTEMPTS = 4
MAX_RATE_LIMIT_DELAY_SECONDS = 300.0


def stable_version(value: str) -> tuple[int, ...]:
    """Validate a stable release and return its comparable version tuple."""
    match = STABLE.fullmatch(value)
    if not match:
        raise ValueError("Expected a stable semantic version: " + value)
    return tuple(int(part) for part in match.groups())


def project_node_version(version_file: Path = PROJECT_NODE_VERSION) -> str:
    """Read the approved Node.js release for new toolchain selections."""
    version = version_file.read_text().strip()
    if not re.fullmatch(
        r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version
    ):
        msg = ".node-version must contain one exact final Node.js release"
        raise ValueError(msg)
    return version


def latest_zig(index: dict[str, Any]) -> str:
    """Choose the newest stable Zig release from its catalog."""
    return max(
        (version for version in index if STABLE.fullmatch(version)), key=stable_version
    )


def fetch_bytes(url: str) -> bytes:
    """Read release metadata over verified HTTPS."""
    if not url.startswith("https://"):
        msg = "Release metadata requires HTTPS"
        raise ValueError(msg)
    parsed_url = urlsplit(url)
    headers = {"User-Agent": "xcsh-toolchain-selection", "Accept": "application/json"}
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    if parsed_url.hostname == "api.github.com" and token:
        headers["Authorization"] = "Bearer " + token
    request = urllib.request.Request(url, headers=headers)  # noqa: S310 - validated HTTPS release URL.
    for attempt in range(MAX_REQUEST_ATTEMPTS):
        try:
            with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310 - only verified HTTPS metadata is requested.
                return response.read()
        except urllib.error.HTTPError as error:
            if (
                parsed_url.hostname != "api.github.com"
                or error.code != GITHUB_RATE_LIMIT_STATUS
            ):
                raise
            retry_after = error.headers.get("Retry-After")
            remaining = error.headers.get("X-RateLimit-Remaining")
            message = error.read(2048).decode("utf-8", errors="replace").lower()
            error.close()
            limited = bool(
                retry_after
                or remaining == "0"
                or "rate limit" in message
                or "abuse detection" in message
            )
            if not limited or attempt + 1 == MAX_REQUEST_ATTEMPTS:
                # GitHub's installation token can be denied access to another
                # public repository. Retry only the known public release
                # endpoints anonymously; never relax access to other API paths.
                if token and (
                    BUN_RELEASE_TAG_PATH.fullmatch(parsed_url.path)
                    or parsed_url.path == "/repos/nextest-rs/nextest/releases"
                ):
                    public_headers = {
                        key: value
                        for key, value in headers.items()
                        if key != "Authorization"
                    }
                    public_request = urllib.request.Request(  # noqa: S310 - explicit public HTTPS release URL.
                        url, headers=public_headers
                    )
                    with urllib.request.urlopen(public_request, timeout=60) as response:  # noqa: S310 - explicit public HTTPS release URL.
                        return response.read()
                raise
            try:
                delay = float(retry_after) if retry_after else 60.0
            except ValueError:
                delay = 60.0
            time.sleep(min(MAX_RATE_LIMIT_DELAY_SECONDS, max(1.0, delay)))
    message = "bounded GitHub release request returned no result"
    raise AssertionError(message)


def resolve_rust(fetch: Callable[[str], bytes]) -> tuple[str, str, str, dict[str, Any]]:
    """Verify the stable Rust manifest and select immutable Rustup archives."""
    rust_manifest = fetch("https://static.rust-lang.org/dist/channel-rust-stable.toml")
    expected_digest = (
        fetch("https://static.rust-lang.org/dist/channel-rust-stable.toml.sha256")
        .decode()
        .split()[0]
    )
    if hashlib.sha256(rust_manifest).hexdigest() != expected_digest:
        msg = "Rust release manifest checksum mismatch"
        raise ValueError(msg)
    match = re.search(
        r'(?ms)^\[pkg\.rust\]\s*version\s*=\s*"(\d+\.\d+\.\d+)\s',
        rust_manifest.decode(),
    )
    if not match:
        msg = "Rust stable manifest has no package version"
        raise ValueError(msg)
    rust = match.group(1)
    stable_version(rust)
    rustup_release = fetch(
        "https://static.rust-lang.org/rustup/release-stable.toml"
    ).decode()
    rustup_match = re.search(r"""(?m)^version\s*=\s*['"]([^'"]+)['"]""", rustup_release)
    if not rustup_match:
        msg = "Rustup stable manifest has no package version"
        raise ValueError(msg)
    rustup = rustup_match.group(1)
    stable_version(rustup)
    rustup_assets = {}
    for host in ("x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"):
        url = (
            "https://static.rust-lang.org/rustup/archive/"
            + rustup
            + "/"
            + host
            + "/rustup-init"
        )
        digest = fetch(url + ".sha256").decode().split()[0]
        rustup_assets[host] = {"url": url, "sha256": digest}
    return rust, expected_digest, rustup, rustup_assets


def resolve_nextest(fetch: Callable[[str], bytes]) -> tuple[str, dict[str, Any]]:
    """Select the stable Cargo Nextest CLI release and its verified archives."""
    endpoint = "https://api.github.com/repos/nextest-rs/nextest/releases"
    page_size = 30
    selected = None
    for page in range(1, 101):
        releases = json.loads(fetch(f"{endpoint}?per_page={page_size}&page={page}"))
        candidates = [
            (match.group(1), release)
            for release in releases
            if not (release.get("draft") or release.get("prerelease"))
            and (
                match := re.fullmatch(
                    r"cargo-nextest-(\d+\.\d+\.\d+)", release["tag_name"]
                )
            )
        ]
        if candidates:
            selected = max(candidates, key=lambda item: stable_version(item[0]))
            break
        if len(releases) < page_size:
            break
    if selected is None:
        msg = "No stable Cargo Nextest CLI release found"
        raise ValueError(msg)

    nextest, release = selected
    nextest_assets = {
        asset["name"]: {
            "url": asset["browser_download_url"],
            "sha256": asset["digest"][7:],
        }
        for asset in release["assets"]
        if asset["name"].startswith(f"cargo-nextest-{nextest}-")
        and asset["name"].endswith((".zip", ".tar.gz"))
        and re.fullmatch(r"sha256:[0-9a-f]{64}", asset.get("digest") or "")
        and asset.get("browser_download_url", "").startswith("https://")
    }
    if not nextest_assets:
        msg = f"No verified Cargo Nextest CLI archives for {nextest}"
        raise ValueError(msg)
    return nextest, nextest_assets


def resolve_node(fetch: Callable[[str], bytes]) -> tuple[str, dict[str, str]]:
    """Read platform archive checksums for the selected Node release."""
    node = project_node_version()
    node_checksums = {}
    for line in (
        fetch("https://nodejs.org/dist/v" + node + "/SHASUMS256.txt")
        .decode()
        .splitlines()
    ):
        digest, name = line.split(None, 1)
        node_checksums[name.strip()] = digest
    return node, node_checksums


def project_bun_version(package_json: Path = PROJECT_PACKAGE_JSON) -> str:
    """Read the qualified stable Bun version from the project manifest."""
    package_manager = json.loads(package_json.read_text()).get("packageManager", "")
    match = re.fullmatch(r"bun@([0-9]+\.[0-9]+\.[0-9]+)", str(package_manager))
    if not match:
        msg = "package.json must declare an exact stable Bun packageManager"
        raise ValueError(msg)
    return match.group(1)


def resolve_bun(fetch: Callable[[str], bytes], version: str) -> dict[str, Any]:
    """Read archive metadata for the project's exact stable Bun release."""
    stable_version(version)
    tag = "bun-v" + version
    release = json.loads(
        fetch("https://api.github.com/repos/oven-sh/bun/releases/tags/" + tag)
    )
    if release["tag_name"] != tag or release.get("prerelease") or release.get("draft"):
        msg = "Bun release metadata does not match the qualified stable version"
        raise ValueError(msg)
    return {
        asset["name"]: {
            "url": asset["browser_download_url"],
            "sha256": asset["digest"].removeprefix("sha256:"),
        }
        for asset in release["assets"]
        if asset.get("digest", "").startswith("sha256:")
    }


def resolve(fetch: Callable[[str], bytes], bun: str) -> dict[str, Any]:
    """Resolve one immutable stable tool selection for the build run."""
    bun_assets = resolve_bun(fetch, bun)
    node, node_checksums = resolve_node(fetch)
    zig_index = json.loads(fetch("https://ziglang.org/download/index.json"))
    zig = latest_zig(zig_index)
    zig_assets = {
        name: {"url": data["tarball"], "sha256": data["shasum"]}
        for name, data in zig_index[zig].items()
        if isinstance(data, dict) and "tarball" in data
    }
    rust, expected_digest, rustup, rustup_assets = resolve_rust(fetch)
    nextest, nextest_assets = resolve_nextest(fetch)
    result = {
        "schemaVersion": 1,
        "rustup": rustup,
        "nextest": nextest,
        "bun": bun,
        "node": node,
        "zig": zig,
        "rust": rust,
        "assets": {
            "bun": bun_assets,
            "zig": zig_assets,
            "nodeChecksums": node_checksums,
            "rustManifestSha256": expected_digest,
            "nextest": nextest_assets,
            "rustup": rustup_assets,
        },
    }
    result["identity"] = hashlib.sha256(
        json.dumps(result, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    validate(result)
    return result


def validate(selection: dict[str, Any]) -> dict[str, Any]:
    """Check the recorded versions, archive metadata and selection digest."""
    if selection.get("schemaVersion") != 1:
        msg = "Unsupported toolchain selection"
        raise ValueError(msg)
    for tool in ("bun", "node", "rust", "zig"):
        stable_version(selection[tool])
    expected = selection["identity"]
    payload = {key: value for key, value in selection.items() if key != "identity"}
    observed = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    if expected != observed:
        msg = "Toolchain selection identity mismatch"
        raise ValueError(msg)
    for tool in ("bun", "zig"):
        if not selection["assets"][tool]:
            raise ValueError("No verified release archives for " + tool)
        for asset in selection["assets"][tool].values():
            if not re.fullmatch(r"[0-9a-f]{64}", asset["sha256"]) or not asset[
                "url"
            ].startswith("https://"):
                msg = "Invalid release archive metadata"
                raise ValueError(msg)
    return selection


def load_or_resolve(
    path: Path,
    fetch: Callable[[str], bytes] = fetch_bytes,
    refresh: bool = False,
    *,
    bun: str | None = None,
    require_existing: bool = False,
) -> dict[str, Any]:
    """Reuse a verified selection or atomically publish a new selection."""
    bun = bun if bun is not None else project_bun_version()
    if path.exists() and not refresh:
        existing = validate(json.loads(path.read_text()))
        if existing["bun"] == bun and (
            require_existing or existing["node"] == project_node_version()
        ):
            return existing
        if require_existing:
            msg = "The shared Bun selection differs from package.json"
            raise ValueError(msg)
    if require_existing:
        msg = "The shared toolchain selection is missing"
        raise ValueError(msg)
    selection = resolve(fetch, bun)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    try:
        temporary.write_text(json.dumps(selection, sort_keys=True, indent=2) + "\n")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return selection


def github_environment(
    selection: dict[str, Any], selection_path: Path
) -> dict[str, str]:
    """Prepare only validated single-line values for the workflow environment."""
    names = {
        "bun": "BUN_VERSION",
        "node": "NODE_VERSION",
        "rust": "RUSTUP_TOOLCHAIN",
        "zig": "ZIG_VERSION",
        "nextest": "CARGO_NEXTEST_VERSION",
    }
    environment = {name: selection[key] for key, name in names.items()}
    environment["XCSH_TOOLCHAIN_IDENTITY"] = selection["identity"]
    environment["XCSH_ZIG_ARCHIVE_IDENTITY"] = hashlib.sha256(
        json.dumps(
            selection["assets"]["zig"], sort_keys=True, separators=(",", ":")
        ).encode()
    ).hexdigest()
    environment["XCSH_TOOLCHAIN_SELECTION"] = str(selection_path.resolve())
    environment["XCSH_TOOLCHAIN_SCRIPTS_ROOT"] = str(
        Path(__file__).resolve().parent.parent
    )
    if any(
        any(character in value for character in ("\r", "\n", "\0"))
        for value in environment.values()
    ):
        msg = "Workflow environment values must be single-line"
        raise ValueError(msg)
    return environment


def main() -> None:
    """Run the toolchain command using its explicit task boundaries."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--package-json", type=Path, default=PROJECT_PACKAGE_JSON)
    parser.add_argument("--project-bun-version", action="store_true")
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--require-existing", action="store_true")
    parser.add_argument("--github-output", type=Path)
    parser.add_argument("--github-env", type=Path)
    parser.add_argument("--field", choices=("bun", "node", "rust", "zig", "identity"))
    args = parser.parse_args()
    bun = project_bun_version(args.package_json)
    if args.project_bun_version:
        print(bun)
        return
    if args.output is None:
        parser.error("--output is required for toolchain selection")
    if args.refresh and args.require_existing:
        parser.error("--refresh cannot be used with --require-existing")
    selection = load_or_resolve(
        args.output,
        refresh=args.refresh,
        bun=bun,
        require_existing=args.require_existing,
    )
    if args.github_output:
        with args.github_output.open("a") as output:
            for key in ("bun", "node", "rust", "zig", "identity", "nextest"):
                output.write(key + "=" + selection[key] + "\n")
    if args.github_env:
        environment = github_environment(selection, args.output)
        with args.github_env.open("a") as output:
            for name, value in environment.items():
                output.write(name + "=" + value + "\n")
    print(
        selection[args.field] if args.field else json.dumps(selection, sort_keys=True)
    )


if __name__ == "__main__":
    main()
