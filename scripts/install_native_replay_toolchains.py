"""Install the verified toolchains needed by the Linux terminal replay."""

import argparse
import hashlib
import json
import re
from pathlib import Path

from install_selected_toolchain import install, target
from resolve_toolchains import (
    fetch_bytes,
    latest_zig,
    project_bun_version,
    resolve_rust,
)


def bun_archives(version: str) -> dict[str, dict[str, str]]:
    """Use Bun's published checksums without the GitHub API quota."""
    base = f"https://github.com/oven-sh/bun/releases/download/bun-v{version}/"
    checksums = {}
    for line in fetch_bytes(base + "SHASUMS256.txt").decode().splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})\s+(bun-[a-z0-9-]+\.zip)", line)
        if match:
            digest, name = match.groups()
            checksums[name] = {"url": base + name, "sha256": digest}
    return checksums


def main() -> None:
    """Install Bun and Zig and record the verified Rust release for rustup."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    destination = parser.parse_args().destination.resolve()
    bun = project_bun_version()
    host = target()
    zig_index = json.loads(fetch_bytes("https://ziglang.org/download/index.json"))
    zig = latest_zig(zig_index)
    zig_archive = zig_index[zig][host]
    rust, rust_checksum, _, _ = resolve_rust(fetch_bytes)
    selection = {
        "bun": bun,
        "zig": zig,
        "rust": rust,
        "assets": {
            "bun": bun_archives(bun),
            "zig": {
                host: {"url": zig_archive["tarball"], "sha256": zig_archive["shasum"]}
            },
            "rustManifestSha256": rust_checksum,
        },
    }
    selection["identity"] = hashlib.sha256(
        json.dumps(selection, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    paths = [install(selection, tool, destination).parent for tool in ("bun", "zig")]
    (destination / "bin-paths").write_text("".join(f"{path}\n" for path in paths))
    (destination / "rust-version").write_text(f"{rust}\n")
    print(f"Verified native replay toolchains (Bun {bun}, Zig {zig}, Rust {rust})")


if __name__ == "__main__":
    main()
