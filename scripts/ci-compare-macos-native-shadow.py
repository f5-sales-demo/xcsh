#!/usr/bin/env python3
# ruff: noqa: N999
# pylint: disable=invalid-name
"""Compare two pairs of verified iMac ARM64 build receipts."""

import json
import os
import re
import sys
from pathlib import Path


def main() -> None:
    """Require two builds per slot with identical source, toolchain and payload."""
    root = Path(sys.argv[1])
    binding = (
        os.environ["GITHUB_SHA"],
        os.environ["GITHUB_RUN_ID"],
        os.environ["GITHUB_RUN_ATTEMPT"],
    )
    slots = {"xcsh-imac-01", "xcsh-imac-02"}
    payloads = set()
    platforms = set()
    rows = [
        "| Pair | Runner | SHA-256 | Bytes |",
        "| --- | --- | --- | ---: |",
    ]
    for pair in (1, 2):
        sample_slots = set()
        for build in (1, 2):
            sample = f"{pair}-{build}"
            receipt = json.loads((root / f"{sample}.json").read_text(encoding="utf-8"))
            digest = receipt["sha256"]
            size = receipt["bytes"]
            slot = receipt["slot"]
            valid_size = (
                isinstance(size, int) and not isinstance(size, bool) and size > 0
            )
            if (
                (
                    receipt["source_sha"],
                    receipt["run"],
                    receipt["attempt"],
                    receipt["sample"],
                )
                != (*binding, sample)
                or (receipt["native_verification"], receipt["seatbelt"])
                != ("passed", "passed")
                or slot not in slots
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
                or not valid_size
            ):
                message = f"Invalid ARM64 native shadow receipt for {sample}"
                raise SystemExit(message)
            rows.append(f"| {pair} | {slot} | `{digest}` | {size} |")
            sample_slots.add(slot)
            payloads.add((digest, size))
            flags = {
                language: re.sub(
                    r"(--remap-path-prefix=|-ffile-prefix-map=)[^=]+=",
                    r"\1<path>=",
                    value,
                )
                for language, value in receipt["flags"].items()
            }
            platforms.add(json.dumps([receipt["toolchain"], flags], sort_keys=True))
        if sample_slots != slots:
            message = f"Pair {pair} did not build on both iMac slots"
            raise SystemExit(message)

    result = "\n".join(rows) + "\n"
    print(result)
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
        summary.write(result)
    if len(platforms) != 1 or len(payloads) != 1:
        message = "The four ARM64 builds did not reproduce with matching toolchains and build flags"
        raise SystemExit(message)


if __name__ == "__main__":
    main()
