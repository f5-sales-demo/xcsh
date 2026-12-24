"""Shared Herdr input and journal checks for background job acceptance."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from typing import TYPE_CHECKING, TypeVar

from .background_poll_fixture import (
    BALANCER,
    INTEGRATION_WATCHES,
    NAMESPACE,
    REQUEST,
    WATCH_CASES,
)
from .common import Json, fail, require, text_content
from .profiles import messages_in, persisted_entries

if TYPE_CHECKING:
    import pathlib
    from collections.abc import Callable

    from .background_poll_fixture import PollFixture

TOOLS_READY = 15.0
T = TypeVar("T")


def herdr(*args: str) -> str:
    """Run a pane operation against the inherited Herdr server."""
    binary = shutil.which("herdr")
    if not binary:
        fail("Herdr is required for this replay")
    return subprocess.run(  # noqa: S603 - resolved executable and fixture-owned pane
        [binary, "pane", *args], check=True, capture_output=True, text=True
    ).stdout


def wait_for(pane: str, marker: str, timeout_ms: int = 15_000) -> None:
    """Wait for the response marker within the owned pane."""
    herdr("wait-output", pane, "--match", marker, "--timeout", str(timeout_ms))


def until(  # noqa: UP047 - the acceptance runner supports Python 3.11
    condition: Callable[[], T], description: str, seconds: float = TOOLS_READY
) -> T:
    """Wait for fresh fixture or journal evidence before issuing the next input."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.02)
    return fail(f"Timed out waiting for {description}")


def wait_for_prompt_ready(pane: str) -> None:
    """Require a qualified model and the idle composer from the same viewport."""

    def ready() -> bool:
        visible = herdr("read", pane, "--source", "visible")
        return "idle" in visible and any(
            f"{family} · LiteLLM" in visible for family in ("Anthropic", "OpenAI")
        )

    until(ready, "the qualified model and idle composer", seconds=40)


def submit_prompt(pane: str, profile: pathlib.Path, prompt: str) -> None:
    """Submit text and Enter together and verify admission in the session journal."""

    def submissions() -> int:
        return sum(
            message.get("role") == "user" and text_content(message) == prompt
            for message in messages_in(profile)
        )

    before = submissions()
    herdr("run", pane, prompt)
    until(lambda: submissions() > before, "the exact submitted prompt")
    require(submissions() == before + 1, "The prompt was submitted more than once")


def exit_fixture(pane: str, marker: str) -> None:
    """Interrupt a failed disposable session if needed and await process exit."""
    herdr("send-keys", pane, "esc", "ctrl+u")
    herdr("send-text", pane, "/exit")
    herdr("send-keys", pane, "enter")
    try:
        wait_for(pane, "Review exit session", 600)
    except subprocess.CalledProcessError:
        pass
    else:
        herdr("send-keys", pane, "down", "enter")
    try:
        wait_for(pane, marker, 5_000)
    except subprocess.CalledProcessError:
        herdr("send-keys", pane, "ctrl+c")
        herdr("send-text", pane, "/exit")
        herdr("send-keys", pane, "enter")
        wait_for(pane, marker, 5_000)


def tool_results(fixture: PollFixture) -> list[str]:
    """Read what the model actually received from the tool calls."""
    return [part for item in fixture.schemas for part in item["results"]]


def watch_completion(profile: pathlib.Path, job_id: str) -> list[Json]:
    """Find the completed or cancelled outcome in the owning journal."""
    try:
        return [
            entry
            for entry in persisted_entries(profile)
            if entry.get("customType") == "async-result-" + job_id
        ]
    except json.JSONDecodeError:
        return []


def with_target(prompt: str, case: str) -> str:
    """Supply the inputs needed to run the frozen prompt in isolation."""
    if case == "H05":
        return prompt + " Use the two fixture inputs in answers.txt."
    if case in WATCH_CASES or case in INTEGRATION_WATCHES:
        target = f"Fixture namespace {NAMESPACE}, HTTP load balancer {BALANCER}."
        if case == "J01":
            target += " Watch exactly /poll/exact in both telemetry sources, every 30 seconds. Start the watch in the background."
        elif case not in {"D06", "H02"}:
            target += f" Fixture request ID {REQUEST}."
        return prompt + " " + target
    return prompt
