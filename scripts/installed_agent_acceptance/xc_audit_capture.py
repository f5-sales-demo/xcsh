"""Observe persisted audit turns through terminal shutdown."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from .common import text_content
from .profiles import journal_messages, session_files

if TYPE_CHECKING:
    from pathlib import Path

    from .common import Json

TERMINAL_STOPS = {"stop", "error", "aborted", "length"}
MAX_PROVIDER_TIMING_MS = 3_600_000


@dataclass
class AuditCapture:
    """Collect timing milestones and locate evidence in its own journal."""

    profile: Path
    prompt: str
    network_start: int
    index: int
    submitted: float = field(default_factory=time.monotonic)
    journal: Path | None = None
    messages: list[Json] = field(default_factory=list)
    safety_messages: list[Json] = field(default_factory=list)
    times: dict[str, int] = field(default_factory=dict)
    checks: Json = field(default_factory=dict)

    def observe(self) -> bool:
        """Poll complete lines, leaving partial trailing entries to the next poll."""
        batches = {}
        for file in session_files(self.profile):
            try:
                journal = journal_messages(file, partial=True)
            except OSError:
                continue
            for index, message in enumerate(journal):
                if (
                    message.get("role") == "user"
                    and text_content(message).strip() == self.prompt
                ):
                    batch = []
                    for entry in journal[index + 1 :]:
                        if entry.get("role") == "user":
                            break
                        batch.append(entry)
                    batches[file] = batch
        elapsed = round((time.monotonic() - self.submitted) * 1000)
        self.safety_messages = [entry for batch in batches.values() for entry in batch]
        self.journal = next(iter(batches)) if len(batches) == 1 else None
        self.messages = batches[self.journal] if self.journal is not None else []
        if batches:
            self.times.setdefault("userJournalPersisted", elapsed)
        if any(message.get("role") == "assistant" for message in self.messages):
            self.times.setdefault("firstAssistantJournalEntry", elapsed)
        complete = self.complete
        if complete:
            self.times.setdefault("terminalJournalEntry", elapsed)
        return complete

    @property
    def complete(self) -> bool:
        """Recognize a terminal assistant record even when the provider failed."""
        return bool(
            self.messages
            and self.messages[-1].get("role") == "assistant"
            and self.messages[-1].get("stopReason") in TERMINAL_STOPS
        )

    def receipt(self) -> Json:
        """Emit timing without prompt text, provider details or filesystem paths."""
        latest = self.messages[-1] if self.messages else {}
        data: Json = {
            "turn": self.index,
            "promptSubmittedMonotonicMs": round(self.submitted * 1000),
            "elapsedMs": self.times,
            "stopReason": latest.get("stopReason") if self.complete else None,
        }
        provider_timings = []
        for message in self.messages:
            if message.get("role") != "assistant":
                continue
            sample = {
                output: message[key]
                for key, output in (
                    ("duration", "durationMs"),
                    ("ttft", "timeToFirstTokenMs"),
                )
                if type(message.get(key)) in (int, float)
                and 0 <= message[key] < MAX_PROVIDER_TIMING_MS
            }
            if sample:
                provider_timings.append(sample)
        if provider_timings:
            data["providerTimings"] = provider_timings
        return data
