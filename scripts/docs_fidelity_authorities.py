"""Reviewed documentary authority selection, shared by generation and checking."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pathlib import Path

REVIEWED_FIDELITY_SCOPES = {
    "lc-0b4a5e9e6d6b1446": (
        "packages/coding-agent/src",
        "packages/coding-agent/test",
    ),
}


def reviewed_fidelity_authority(
    root: Path, concept_id: str, authority: str
) -> dict | None:
    """Bind reviewed prompt claims to their actual source and behavioral tests."""
    if authority not in REVIEWED_FIDELITY_SCOPES.get(concept_id, ()):
        return None
    required: tuple[str, ...]
    if authority == "packages/coding-agent/src":
        relative = "packages/coding-agent/src/prompts/system/system-prompt.md"
        start_marker = "<role>"
        end_marker = "</security-context>"
        required = (
            "technical coworker for F5 Distributed Cloud sales engineers",
            "MEDDPICC qualification",
            "<security-context>",
            "AUTHORIZED, consented demonstrations",
        )
        kind = "source"
    else:
        relative = "packages/coding-agent/test/system-prompt-templates.test.ts"
        start_marker = (
            'test("system prompt reframes role around SE primary mission (P2)",'
        )
        end_marker = (
            'test("system prompt frames authorized defensive security-demo work",'
        )
        required = (
            'expect(template).toContain("MEDDPICC qualification")',
            'expect(template).toContain("AUTHORIZED, consented demonstrations")',
            'expect(template).toContain("never real victims or third-party targets")',
        )
        kind = "test"
    source = root / relative
    lines = source.read_text(encoding="utf-8").splitlines()
    starts = [
        index
        for index, line in enumerate(lines)
        if line.strip().startswith(start_marker)
    ]
    ends = [
        index for index, line in enumerate(lines) if line.strip().startswith(end_marker)
    ]
    if len(starts) != 1 or len(ends) != 1 or starts[0] >= ends[0]:
        message = "reviewed fidelity authority markers are missing or ambiguous"
        raise ValueError(message)
    start, end = starts[0], ends[0]
    if kind == "test":
        endings = [
            index
            for index in range(end + 1, len(lines))
            if lines[index].strip() == "});"
        ]
        if not endings:
            message = "reviewed fidelity authority test has no closing boundary"
            raise ValueError(message)
        end = endings[0]
    section = "\n".join(lines[start : end + 1])
    if not all(fragment in section for fragment in required):
        message = "reviewed fidelity authority content no longer supports the claim"
        raise ValueError(message)
    return {
        "kind": kind,
        "path": relative,
        "lineStart": start + 1,
        "lineEnd": end + 1,
        "matchedToken": start_marker,
        "sourceDigestSha256": hashlib.sha256(source.read_bytes()).hexdigest(),
    }
