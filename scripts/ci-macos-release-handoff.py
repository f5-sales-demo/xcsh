#!/usr/bin/env python3
"""Bind the statically verified macOS payload to an exact release and workflow run."""

import argparse
import hashlib
import json
import re
from pathlib import Path


def identity(args):
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", args.tag):
        raise ValueError("expected an exact stable release tag")
    if not re.fullmatch(r"[0-9a-f]{40}", args.source_sha):
        raise ValueError("expected a full source commit SHA")
    for run in (args.source_run, args.verification_run, args.recovery_run or "1"):
        if not re.fullmatch(r"[1-9][0-9]*", run):
            raise ValueError("expected a numeric GitHub run ID")
    return {
        "schema": 1,
        "tag": args.tag,
        "source_sha": args.source_sha,
        "source_run": args.source_run,
        "recovery_run": args.recovery_run,
        "verification_run": args.verification_run,
    }


def expected_assets(tag):
    version = tuple(map(int, tag[1:].split(".")))
    names = {
        "pi_natives.darwin-arm64.node",
        "pi_natives.darwin-x64-baseline.node",
        "pi_natives.darwin-x64-modern.node",
    }
    for arch in ("arm64", "x64"):
        stem = f"xcsh-darwin-{arch}"
        names.update(stem + suffix for suffix in ("", ".pkg", ".provenance.json", ".zip"))
        if version >= (25, 2, 4):
            names.update(stem + suffix for suffix in (".dmg", ".homebrew.provenance.json"))
    return names


def describe(file):
    if file.is_symlink() or not file.is_file():
        raise ValueError(f"{file.name} must be a regular file")
    digest = hashlib.sha256()
    size = 0
    with file.open("rb") as payload:
        for chunk in iter(lambda: payload.read(1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
    if not size:
        raise ValueError(f"{file.name} is empty")
    return {"digest": f"sha256:{digest.hexdigest()}", "size": size}


def require_inventory(root, expected):
    if {file.name for file in root.iterdir()} != expected:
        raise ValueError("unexpected macOS asset inventory")


def check_release(manifest, release):
    if (
        release["tag_name"] != manifest["tag"]
        or release["immutable"] is not True
        or release["draft"] is not False
        or release["prerelease"] is not False
    ):
        raise ValueError("expected an immutable stable release of the exact tag")
    assets = release["assets"]
    expected_count = 17 + len(manifest["assets"])
    if len(assets) != expected_count or len({asset["name"] for asset in assets}) != expected_count:
        raise ValueError(f"expected {expected_count} distinct published assets")
    published = {asset["name"]: asset for asset in assets}
    for name, verified in manifest["assets"].items():
        asset = published.get(name, {})
        if asset.get("state") != "uploaded" or any(asset.get(key) != value for key, value in verified.items()):
            raise ValueError(f"{name} differs from the verified release handoff")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("create", "verify", "verify-release", "verify-homebrew"))
    parser.add_argument("manifest", type=Path)
    parser.add_argument("tag")
    parser.add_argument("source_sha")
    parser.add_argument("source_run")
    parser.add_argument("verification_run")
    parser.add_argument("--recovery-run", default="")
    parser.add_argument("--assets", type=Path)
    parser.add_argument("--release", type=Path)
    args = parser.parse_args()

    binding = identity(args)
    expected = expected_assets(args.tag)
    if args.operation == "create":
        require_inventory(args.assets, expected)
        manifest = {**binding, "assets": {name: describe(args.assets / name) for name in sorted(expected)}}
        args.manifest.write_text(json.dumps(manifest, indent=2) + "\n")
        return

    manifest = json.loads(args.manifest.read_text())
    if set(manifest) != set(binding) | {"assets"} or any(manifest.get(key) != value for key, value in binding.items()):
        raise ValueError("macOS manifest release or run binding differs")
    if manifest["assets"].keys() != expected:
        raise ValueError("unexpected macOS manifest inventory")
    for name, entry in manifest["assets"].items():
        if (
            set(entry) != {"digest", "size"}
            or not re.fullmatch(r"sha256:[0-9a-f]{64}", entry["digest"])
            or type(entry["size"]) is not int
            or entry["size"] <= 0
        ):
            raise ValueError(f"{name} has an invalid manifest entry")

    if args.operation in ("verify-release", "verify-homebrew"):
        check_release(manifest, json.loads(args.release.read_text()))
    if args.operation in ("verify", "verify-homebrew"):
        if args.operation == "verify-homebrew":
            extension = ".dmg" if "xcsh-darwin-arm64.dmg" in expected else ".zip"
            expected = {f"xcsh-darwin-{arch}{extension}" for arch in ("arm64", "x64")}
        require_inventory(args.assets, expected)
        for name in sorted(expected):
            if describe(args.assets / name) != manifest["assets"][name]:
                raise ValueError(f"{name} differs from the verified release handoff")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise SystemExit(str(error)) from None
