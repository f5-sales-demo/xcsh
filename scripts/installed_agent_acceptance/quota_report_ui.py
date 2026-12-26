"""Check quota discovery, report disclosure, and export in the terminal replay."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from .common import Json, fail

if TYPE_CHECKING:
    import pathlib

    from .terminal import Terminal


def verify_quota_discovery(terminal: Terminal) -> None:
    """Check the command suggestion and return to the plain editor."""
    terminal.send("/quo")
    terminal.wait(lambda: "/quotas" in terminal.screen.text(), "quota-autocomplete")
    terminal.send("\x1b")
    terminal.wait(
        lambda: "/quotas" not in terminal.screen.text(), "quota-autocomplete-dismissed"
    )
    terminal.send("\x15")
    terminal.wait(lambda: "/quo" not in terminal.screen.text(), "quota-editor-cleared")


def verify_report_card(
    terminal: Terminal, result: Json, tight_count: int | None
) -> int:
    """Open the quota card and account for every captured row while scrolling."""
    keys = [row["key"] for row in result["details"]["rows"]]
    terminal.wait(lambda: "Show details" in terminal.screen.text(), "folded-quota-card")
    if "Tenant quota report" in terminal.screen.text():
        fail("folded quota card showed the full report")
    if tight_count is not None and not (
        f"{tight_count} tight" in terminal.screen.text()
        and "Partial quota data" in terminal.screen.text()
    ):
        fail("folded quota card omitted pressure or partial coverage")
    terminal.send("\x0f")
    terminal.wait(
        lambda: "Hide details" in terminal.screen.text(), "expanded-quota-card"
    )
    seen: set[str] = set()
    expected = set(keys)
    saw_report = False
    saw_reopen = False
    for _ in range(max(1, len(keys))):
        terminal.settle()
        screen = terminal.screen.text()
        saw_report |= "Tenant quota report" in screen
        saw_reopen |= "/quotas --last" in screen
        rows = [
            line[1:].strip().split(maxsplit=1)[0]
            for line in (row.lstrip() for row in screen.splitlines())
            if line.startswith("|") and line[1:].strip()
        ]
        seen.update(expected.intersection(rows))
        if seen == expected and saw_report and saw_reopen:
            break
        terminal.send("\x1b[6~")
    if (
        not keys
        or len(keys) != len(expected)
        or seen != expected
        or not saw_report
        or not saw_reopen
    ):
        fail("expanded quota card did not render every captured row")
    terminal.send("\x0f")
    terminal.wait(
        lambda: "Show details" in terminal.screen.text(), "refolded-quota-card"
    )
    terminal.send("\x1b")
    terminal.settle()
    return len(keys)


def verify_reopened_export(terminal: Terminal, cwd: pathlib.Path, report: Json) -> None:
    """Reopen this session's chat observation and verify the complete JSON export."""
    terminal.send("/quotas --last\r")
    terminal.wait(
        lambda: "to open quota details" in terminal.screen.text(), "quota-last-report"
    )
    terminal.send("\x1bOS")
    terminal.wait(
        lambda: "Export quota report" in terminal.screen.text(), "quota-export-format"
    )
    terminal.send("\x1b[B\r")
    terminal.wait(
        lambda: "Save quota report as JSON" in terminal.screen.text(),
        "quota-export-destination",
    )
    destination = cwd / "quota-acceptance.json"
    terminal.send("\x15" + destination.name + "\r")
    terminal.wait(
        lambda: (
            "Save quota report" in terminal.screen.text()
            and "Save quota report as JSON" not in terminal.screen.text()
        ),
        "quota-export-review",
    )
    terminal.send("\x1b[B\r")
    terminal.wait(destination.is_file, "quota-export-written")
    exported = json.loads(destination.read_text())
    exported_report = exported["report"]
    if len(exported_report["rows"]) != len(report["rows"]):
        fail("reopened quota export did not contain every captured row")
    captured_rows = [
        {key: row[key] for key in captured_row}
        for row, captured_row in zip(
            exported_report["rows"], report["rows"], strict=True
        )
    ]
    if exported["version"] != 1 or {**exported_report, "rows": captured_rows} != report:
        fail("reopened quota export disagreed with the captured report")
    terminal.wait(
        lambda: (
            "Quota report saved" in terminal.screen.text()
            and "to open quota details" in terminal.screen.text()
        ),
        "quota-export-saved",
    )
    terminal.send("\x1b")
    terminal.wait(terminal.has_context_indicator, "quota-last-dismissed")
