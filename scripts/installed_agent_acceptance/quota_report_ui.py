"""Check quota discovery, report disclosure, and export in the terminal replay."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING

from .common import Json, fail

if TYPE_CHECKING:
    import pathlib

    from .terminal import Terminal


def normalized(value: str) -> str:
    """Allow PTY wrapping and the synthetic endpoint's loopback tenant name."""
    value = re.sub(
        r"Tenant (?:127(?:\.0\.0\.1)?|example-alpha|example-beta) · tenant-wide",
        "Tenant fixture · tenant-wide",
        value,
    )
    return " ".join(value.split())


def verdict_matches(expected: str, actual: str) -> bool:
    """Recognize the current wording of the unresolved-quantity clarification."""
    return normalized(expected) in normalized(actual) or (
        expected == "Which exact object quota key"
        and "Which quota and quantity should I check" in actual
    )


def slash_verdict_matches(expected: str, visible: str) -> bool:
    """Recognize the same decision and category counts in structured report sections."""
    if verdict_matches(expected, visible):
        return True
    text = normalized(visible.replace("|", " ").replace("│", " "))
    capacity = re.fullmatch(
        r"(Fits|Insufficient capacity|Capacity unknown) · requested (\d+)", expected
    )
    if capacity:
        return capacity[1] in text and f"Requested {capacity[2]}" in text
    counts = re.findall(r"(\d+) (object|resource|API limit)s?\b", expected)
    category = {
        "object": "Object quotas",
        "resource": "Resource quotas",
        "API limit": "API limits",
    }
    if len(counts) == 1 and "F5 refresh" in text:
        return bool(re.search(rf"\bRows \d+-\d+ of {counts[0][0]}\b", text))
    return bool(counts) and all(
        f"{category[kind]} {count} captured" in text for count, kind in counts
    )


def slash_turn(terminal: Terminal, turn: Json) -> Json:
    """Run a slash report and return to the editor before the next turn."""
    terminal.settle(0.08)
    old_size = len(terminal.raw)
    command = turn["user"].strip()
    terminal.send(command + "\r")
    bare = command == "/quotas"
    picker = False
    overview = False
    if bare:
        terminal.wait(
            lambda: (
                "Quota categories" in terminal.screen.text()
                or "[Object Limits]" in terminal.screen.text()
            ),
            "quota-browser",
        )
        picker = "Quota categories" in terminal.screen.text()
        if picker:
            terminal.send("\r")
        elif "Usage unavailable" not in turn["verdict"]:
            terminal.wait(
                lambda: "Observed " in terminal.screen.text(), "quota-observation"
            )
            terminal.send("\x1b[17~")  # F6
            overview = True
    terminal.wait(
        lambda: (
            len(terminal.raw) > old_size
            and slash_verdict_matches(turn["verdict"], terminal.screen.text())
        ),
        "quota-slash-verdict",
        seconds=15,
    )
    screen = terminal.screen.text()
    if "F5 refresh" in screen and "to open quota details" not in screen:
        dismiss_quota_view(terminal, "F5 refresh")
    elif turn["allowedCalls"]:
        dismiss_quota_view(terminal, "to open quota details")
        if picker:
            dismiss_quota_view(terminal, "Quota categories")
        if overview:
            dismiss_quota_view(terminal, "F5 refresh")
    return {"slash": True}


def dismiss_quota_view(terminal: Terminal, marker: str) -> None:
    """Wait for the view to receive Escape before sending another action."""
    terminal.wait(lambda: marker in terminal.screen.text(), "quota-view")
    terminal.send("\x1b")
    terminal.wait(lambda: marker not in terminal.screen.text(), "quota-view-dismissed")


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
