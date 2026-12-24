"""Replay sanitized background polling through an owned Herdr pane."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from typing import TYPE_CHECKING, TypeVar

from .common import (
    CONTEXT_A,
    CONTEXT_B,
    CONTEXT_IDS,
    AcceptanceError,
    Json,
    fail,
    require,
    text_content,
    write_json,
)
from .profiles import make_profile, messages_in, persisted_entries, session_files

if TYPE_CHECKING:
    from collections.abc import Callable

from .background_poll_fixture import (
    BACKGROUND_CASES,
    BALANCER,
    CASE_SCRIPTS,
    CONCURRENT_CASES,
    HEALTH_CASES,
    HOST,
    INTEGRATION_WATCHES,
    NAMED_LOAD_BALANCER,
    NAMESPACE,
    REQUEST,
    SECOND_TURN,
    TERMINAL_CASES,
    THIRD_TURN,
    WATCH_CASES,
    PollFixture,
    load_cases,
    load_integration_cases,
)

LIVE_CASES = {"D01", "D07", "D13", "H02", "H05", "I01"}
D11_OVERLAP_DELAY_SECONDS = 23
CADENCE_BOUNDS_MS = (29_800, 31_500)
ESCAPE_LIMIT_MS = 3_500
WAIT_CASE_MS = 2_000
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


def finish_background(pane: str, profile: pathlib.Path, fixture: PollFixture) -> None:
    """Drive the user interaction and verify a single independent completion."""
    job_id = until(lambda: fixture.replay.job_id, "telemetry job ID")
    case = fixture.case
    if case == "D11":
        fixture.replay.phase = SECOND_TURN
        submit_prompt(pane, profile, "Reply with WORKING.")
        until(lambda: "WORKING" in fixture.answers, "the second turn")
        require(
            len(fixture.reads) == 1,
            "The second turn must finish while the watch is running",
        )
        delay = fixture.reads[0]["at"] + D11_OVERLAP_DELAY_SECONDS - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        fixture.replay.phase = THIRD_TURN
        submit_prompt(pane, profile, "Wait twelve seconds and then reply.")
        until(
            lambda: any(action["tool"] == "clock_sleep" for action in fixture.actions),
            "the overlapping third turn",
        )
    elif case == "D12":
        herdr("run", pane, f"/stop {job_id}")
    elif case == "D17":
        until(lambda: fixture.reads, "the first scoped read")
        herdr("run", pane, "/namespace poll-other")
        wait_for(pane, "127:poll-other")
    elif case == "H04":
        until(lambda: fixture.reads, "the first scoped read")
        herdr("run", pane, "/new")
        wait_for(pane, "Confirm change")
        herdr("send-keys", pane, "down", "enter")
        until(
            lambda: watch_completion(profile, job_id),
            "the owner journal after switching",
        )
        fixture.replay.phase = SECOND_TURN
        submit_prompt(pane, profile, f"Look up the old job {job_id}.")
        until(
            lambda: "FIXTURE_OLD_JOB_LOOKUP" in fixture.answers,
            "lookup in the replacement session",
        )
        require(
            any("No matching jobs found" in part for part in tool_results(fixture)),
            "Old job remained accessible",
        )
    records = until(
        lambda: watch_completion(profile, job_id),
        "the background completion",
        seconds=38,
    )
    require(len(records) == 1, "Expected exactly one persisted completion")
    outcome = records[0]["details"]["watch"]
    expected = {
        "D11": {"matched"},
        "D12": {"cancelled"},
        "D17": {"cancelled", "scope_changed"},
        "H02": {"matched"},
        "H04": {"cancelled", "scope_changed"},
    }[case]
    require(outcome["status"] in expected, "Unexpected background outcome")
    if case == "D11":
        wait_for(pane, "match observed")
        require(
            "FIXTURE_THIRD_DONE" not in fixture.answers,
            "Completion did not render during the active turn",
        )
        until(
            lambda: "FIXTURE_THIRD_DONE" in fixture.answers,
            "the end of the overlapping turn",
        )
        require(
            len(fixture.reads) == SECOND_TURN,
            "Expected the initial read and the 30-second read",
        )
        cadence = fixture.reads[1]["elapsedMs"] - fixture.reads[0]["elapsedMs"]
        require(
            CADENCE_BOUNDS_MS[0] <= cadence <= CADENCE_BOUNDS_MS[1],
            f"Unexpected real cadence {cadence} ms",
        )
    if case == "D12":
        require(not fixture.reads, "The delayed watch dispatched after cancellation")
    if case == "H02":
        require(
            outcome.get("firstObserved") == "access",
            "The watch did not stop on the first source",
        )


def wait_for_idle_answer(
    profile: pathlib.Path, previous: int, *, seconds: float = 45
) -> Json:
    """Use persisted assistant settlement as evidence for one live turn."""

    def completed() -> Json:
        answers = [
            message
            for message in messages_in(profile)
            if message.get("role") == "assistant"
            and message.get("stopReason") == "stop"
        ]
        return answers[previous] if len(answers) > previous else {}

    return until(completed, "the live turn's settled reply", seconds=seconds)


def exercise_live_compound(
    pane: str, profile: pathlib.Path, prompt: str, fixture: PollFixture
) -> Json:
    """Drive independent turns and inspect only live payload marker counts."""
    trace = profile.parent / "watch-payload-counts.jsonl"

    def counts() -> list[Json]:
        return (
            [json.loads(line) for line in trace.read_text().splitlines()]
            if trace.exists()
            else []
        )

    submit_prompt(pane, profile, with_target(prompt, fixture.case))
    wait_for_idle_answer(profile, 0, seconds=85)
    results = messages_in(profile)
    job_id = next(
        (
            message["details"]["watchJobId"]
            for message in results
            if (message.get("details") or {}).get("watchJobId")
        ),
        None,
    )
    require(job_id, "The live model did not start the background watch")
    require(fixture.named_reads, "The live model did not read the named load balancer")
    require(
        len(fixture.reads) == SECOND_TURN,
        "The first turn did not finish during the watch interval",
    )
    wait_for(pane, "Telemetry watch waiting")
    submit_prompt(pane, profile, "Reply with WORKING.")
    wait_for_idle_answer(profile, 1, seconds=20)
    require(
        len(fixture.reads) == SECOND_TURN,
        "The independent live turn missed the first interval",
    )
    before_third = fixture.reads[0]["at"] + D11_OVERLAP_DELAY_SECONDS - time.monotonic()
    if before_third > 0:
        time.sleep(before_third)
    submit_prompt(
        pane, profile, "Use clock_sleep to wait 12 seconds, then reply with DONE."
    )
    outcomes = until(
        lambda: watch_completion(profile, job_id), "live watch completion", seconds=36
    )
    require(len(outcomes) == 1, "Expected one live watch outcome")
    watch = outcomes[0]["details"]["watch"]
    require(
        watch["status"] == "matched" and watch["firstObserved"] == "security",
        "Unexpected live coverage",
    )
    wait_for_idle_answer(profile, SECOND_TURN)
    before_followup = len(counts())
    submit_prompt(pane, profile, "Reply with FOLLOWUP.")
    wait_for_idle_answer(profile, THIRD_TURN)
    requests = counts()
    require(
        sum(request.get("count", 0) for request in requests[:before_followup]) == 1
        and all(request.get("count") == 0 for request in requests[before_followup:]),
        "The live request did not carry the watch once",
    )
    access = [read["elapsedMs"] for read in fixture.reads if read["source"] == "access"]
    require(len(access) == SECOND_TURN, "Expected two live access-log reads")
    cadence = access[1] - access[0]
    require(
        CADENCE_BOUNDS_MS[0] <= cadence <= CADENCE_BOUNDS_MS[1],
        "Incorrect live cadence",
    )
    return {
        "requestsWithWatchOutcome": 1,
        "observedRequests": len(requests),
        "cadenceMs": cadence,
    }


def exercise_concurrent_job(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Inspect two jobs and settle only the selected terminal or observation."""
    if fixture.case == "I03":
        require(
            fixture.task_started.wait(15),
            "The task did not reach its independent provider request",
        )
        wait_for(pane, "2 jobs running")
        herdr("run", pane, f"/stop {fixture.replay.job_id}")
        stopped = until(
            lambda: watch_completion(profile, fixture.replay.job_id),
            "the watch stop receipt",
        )
        require(len(stopped) == 1, "Expected one watch stop receipt")
        fixture.release_task.set()
        until(
            lambda: "FIXTURE_TASK_FOLLOWUP" in fixture.answers,
            "the independent task follow-up",
            seconds=30,
        )
        return
    other_id = fixture.other_job
    require(other_id, "Missing second job ID")
    wait_for(pane, "2 jobs running")
    herdr("run", pane, "/jobs")
    wait_for(pane, other_id)
    wait_for(pane, fixture.replay.job_id)
    if fixture.case == "I02":
        wait_for(pane, "Stop observation with /stop")
    herdr("send-keys", pane, "esc")
    if fixture.case == "I02":
        herdr("run", pane, f"/stop {other_id}")
        records = until(
            lambda: watch_completion(profile, other_id), "the certificate stop receipt"
        )
        require(
            len(records) == 1
            and "XC handles certificate issuance independently"
            in records[0]["content"],
            "Expected one observation-only stop receipt",
        )
    else:
        fixture.replay.phase = SECOND_TURN
        submit_prompt(
            pane,
            profile,
            "Send hello to the waiting terminal, and report its exit code.",
        )
        until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "the terminal result")
        results = tool_results(fixture)
        require(
            any("terminal-receipt:hello" in result for result in results)
            and any("exited with status 7" in result for result in results),
            "Terminal output or exit status was lost",
        )
        records = until(
            lambda: watch_completion(profile, other_id), "the terminal exit record"
        )
        require(len(records) == 1, "Expected one terminal exit record")
    require(
        not watch_completion(profile, fixture.replay.job_id),
        "Settling the other job stopped the watch",
    )


def exercise_read_only_tools(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Resize the owned pane while scoped foreground reads share the running watch."""
    split = json.loads(
        herdr("split", "--pane", pane, "--direction", "right", "--no-focus")
    )
    sibling = split["result"]["pane"]["pane_id"]
    try:
        wait_for(pane, "Telemetry watch")
        fixture.replay.phase = SECOND_TURN
        submit_prompt(
            pane,
            profile,
            "Read the named load balancer, trace req-exact, and review the saved TLS configuration.",
        )
        until(lambda: fixture.named_reads, "a named read at the narrow width")
        herdr("resize", "--pane", pane, "--direction", "right", "--amount", "0.08")
        until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "read-only operations")
        require(
            set(fixture.trace_reads) == {"access", "security"},
            "The request trace omitted a source",
        )
        require(
            any(
                message.get("toolName") == "tls_audit" and not message.get("isError")
                for message in messages_in(profile)
            ),
            "The saved TLS audit did not return a report",
        )
    finally:
        herdr("close", sibling)


def seed_managed_context(profile: pathlib.Path) -> None:
    """Make the seeded general journal reopen in the synthetic managed tenant."""
    saved = profile / "xdg-config/xcsh/contexts" / f"{CONTEXT_IDS['context-a']}.json"
    context = json.loads(saved.read_text())
    context["delegatedAccess"] = True
    write_json(saved, context)
    journal = session_files(profile)[0]
    entries = [json.loads(line) for line in journal.read_text().splitlines()]
    for entry in entries:
        binding = entry.get("contextBinding")
        if binding:
            binding["tenant"] = {"kind": "managed", "tenantId": "alpha-id"}
    journal.write_text("".join(json.dumps(entry) + "\n" for entry in entries))


def rotate_fixture_credential(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Reapply the current profile after rotating just the fixture credential."""
    file = profile / "xdg-config/xcsh/contexts" / f"{CONTEXT_IDS['context-a']}.json"
    saved = json.loads(file.read_text())
    token = "synthetic-rotated-" + uuid.uuid4().hex
    saved["apiToken"] = token
    fixture.state.tokens["context-a"] = token
    write_json(file, saved)
    herdr("run", pane, f"/context activate {CONTEXT_A}")


def finish_delegated_watch(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> Json:
    """Confirm that the managed query cannot reach the operating turn."""
    job_id = fixture.replay.job_id
    records = until(
        lambda: watch_completion(profile, job_id), "the old managed-tenant outcome"
    )
    require(
        len(records) == 1
        and records[0]["details"]["watch"]["status"] in {"scope_changed", "cancelled"},
        "The managed watch did not stop",
    )
    require(
        any(
            request["path"].startswith("/managed_tenant/alpha/")
            and request["credentialMatches"]
            for request in fixture.events.requests
            if request["method"] == "POST"
        ),
        "The telemetry read did not use the managed tenant route",
    )
    fixture.replay.phase = THIRD_TURN
    submit_prompt(pane, profile, "Reply from the operating context.")
    until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "the operating turn")
    require(
        not any(schema["watchOutcomes"] for schema in fixture.schemas),
        "Managed facts reached the operating request",
    )
    return {"composerStatus": True, "outcomeRequests": 0, "cadenceMs": None}


def exercise_integration(
    pane: str,
    profile: pathlib.Path,
    prompt: str,
    fixture: PollFixture,
    *,
    baseline: bool,
    reopen: Callable[[], None],
) -> Json:
    """Check the provider request and owning journal alongside the composer."""
    case = fixture.case
    submit_prompt(pane, profile, with_target(prompt, case))
    wait_for(pane, "FIXTURE_WATCH_STARTED")
    job_id = until(lambda: fixture.replay.job_id, "the watch ID")
    screen = herdr("read", pane, "--source", "visible")
    composer_status = (
        "2 jobs running" if case in CONCURRENT_CASES else "Telemetry watch "
    ) in screen
    if not baseline:
        require(composer_status, "Missing active watch progress by the composer")
    if case == "I01":
        require(
            fixture.named_reads
            == [{"path": NAMED_LOAD_BALANCER, "credentialMatches": True}],
            "Expected one authorized GET of the named load balancer",
        )
        fixture.replay.phase = SECOND_TURN
        submit_prompt(pane, profile, "Reply with WORKING.")
        until(lambda: "WORKING" in fixture.answers, "the independent second turn")
        require(
            len(fixture.reads) == SECOND_TURN,
            "The second turn did not fit between sweeps",
        )
        wait = fixture.reads[0]["at"] + D11_OVERLAP_DELAY_SECONDS - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        fixture.replay.phase = THIRD_TURN
        submit_prompt(pane, profile, "Wait twelve seconds and then reply.")
        until(
            lambda: any(action["tool"] == "clock_sleep" for action in fixture.actions),
            "the third turn clock tool",
        )
    elif case in CONCURRENT_CASES:
        exercise_concurrent_job(pane, profile, fixture)
    elif case == "I11":
        exercise_read_only_tools(pane, profile, fixture)
    elif case in {"I05", "I06", "I07"}:
        require(fixture.late_request.wait(15), "No in-flight fixture read")
        if case == "I05":
            herdr("run", pane, "/namespace poll-other")
            wait_for(pane, "127:poll-other")
        else:
            if case == "I07":
                herdr("run", pane, "/tenant --operating")
                wait_for(pane, "127:default")
                fixture.release_late_request.set()
                return finish_delegated_watch(pane, profile, fixture)
            herdr("run", pane, f"/context activate {CONTEXT_B}")
            until(
                lambda: any(
                    entry.get("contextName") == CONTEXT_IDS["context-b"]
                    for entry in persisted_entries(profile)
                ),
                "activation of the second context",
            )
            herdr("run", pane, f"/context activate {CONTEXT_A}")
        fixture.release_late_request.set()
    elif case == "I08":
        require(
            "next check" in screen and not fixture.reads,
            "The delayed watch started early",
        )
        rotate_fixture_credential(pane, profile, fixture)
    elif case == "I10":
        fixture.replay.phase = SECOND_TURN
        submit_prompt(pane, profile, "Use poll to wait for the running watch.")
        until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "the poll result")

    outcomes = until(
        lambda: watch_completion(profile, job_id),
        "the owning terminal record",
        seconds=38,
    )
    require(len(outcomes) == 1, "Expected one terminal record")
    watch = outcomes[0]["details"]["watch"]
    scope_changes = {"I05", "I06", "I08"}
    expected = (
        "cancelled"
        if case == "I03"
        else "scope_changed"
        if case in scope_changes
        else ("timeout" if case == "I09" else "matched")
    )
    allowed = {expected, "cancelled"} if case in {"I06", "I08"} else {expected}
    require(watch["status"] in allowed, "Unexpected watch outcome")
    if case in scope_changes and watch["status"] == "scope_changed":
        require(
            watch == {"status": "scope_changed"}, "Old scope facts entered the journal"
        )
        if case == "I08":
            require(not fixture.reads, "A read dispatched after credential rotation")
    elif case == "I09":
        access, security = (
            watch["sources"][source] for source in ("access", "security")
        )
        require(
            access["empty"] and access["partial"] and security["errors"],
            "Incomplete coverage accounting",
        )

    if case == "I01":
        wait_for(pane, "match observed")
        require(
            "FIXTURE_THIRD_DONE" not in fixture.answers,
            "Watch settled outside the third turn",
        )
        until(lambda: "FIXTURE_THIRD_DONE" in fixture.answers, "the third turn reply")
        access = [read for read in fixture.reads if read["source"] == "access"]
        require(len(access) == SECOND_TURN, "Expected two access reads")
        cadence = access[1]["elapsedMs"] - access[0]["elapsedMs"]
        require(
            CADENCE_BOUNDS_MS[0] <= cadence <= CADENCE_BOUNDS_MS[1],
            "Incorrect watch cadence",
        )
        require(watch["firstObserved"] == "security", "Incorrect first observed source")
    else:
        cadence = None

    if case not in {"I03", "I10"}:
        count = len(fixture.schemas)
        fixture.replay.phase = 4 if case == "I01" else THIRD_TURN
        submit_prompt(pane, profile, "Reply to this follow-up.")
        until(lambda: len(fixture.schemas) > count, "the next provider request")
    if case == "I12":
        before_reopen = len(fixture.schemas)
        reopen()
        wait_for(pane, "match observed")
        submit_prompt(pane, profile, "Reply after reopening.")
        until(lambda: len(fixture.schemas) > before_reopen, "a request after reopening")
        require(
            len(watch_completion(profile, job_id)) == 1,
            "The historical outcome was duplicated",
        )

    requests = [schema for schema in fixture.schemas if schema["watchOutcomes"]]
    expected_count = int(
        not baseline and case in {"I01", "I02", "I04", "I09", "I11", "I12"}
    )
    require(
        len(requests) == expected_count,
        "Incorrect number of requests with a background outcome",
    )
    if expected_count:
        require(
            job_id in requests[0]["watchOutcomes"][0],
            "Wrong job in the provider request",
        )
    if case == "I01" and expected_count:
        require(
            requests[0]["phase"] == THIRD_TURN
            and any("Wait complete" in text for text in requests[0]["results"]),
            "The completion did not follow the third turn tool-result batch",
        )
    if case == "I10":
        require(
            sum("requested match observed" in item for item in tool_results(fixture))
            == 1,
            "Expected the terminal observation in one poll result",
        )
    return {
        "composerStatus": composer_status,
        "outcomeRequests": len(requests),
        "cadenceMs": cadence,
    }


def exercise_case(
    pane: str,
    profile: pathlib.Path,
    cwd: pathlib.Path,
    prompt: str,
    fixture: PollFixture,
) -> None:
    """Exercise one frozen prompt and confirm its semantic evidence."""
    case = fixture.case
    file_timer = None
    if case == "D02":
        file_timer = threading.Timer(
            0.65, (cwd / "ready.txt").write_text, args=("ready\n",)
        )
        file_timer.start()
    try:
        submit_prompt(pane, profile, with_target(prompt, case))
        if case in {"D15", "D16", "H06"}:
            until(lambda: fixture.actions, "clock_sleep dispatch")
            wait_for(pane, "Wait · running")
            time.sleep(fixture.spec.get("escapeAfterMs", 400) / 1000)
            if case == "D15":
                submit_prompt(pane, profile, fixture.spec["steering"])
                until(
                    lambda: "STEERED" in fixture.answers,
                    "the steered response",
                    seconds=3.0,
                )
            elif case == "D16":
                herdr("send-text", pane, fixture.spec["queuedMessage"])
                herdr("send-keys", pane, "ctrl+enter")
                until(lambda: "SECOND" in fixture.answers, "the queued response")
                require(
                    fixture.answers == ["FIRST", "SECOND"],
                    "The queued prompt did not wait its turn",
                )
                require(
                    any("Wait complete" in part for part in tool_results(fixture)),
                    "The queued prompt shortened the wait",
                )
            else:
                herdr("send-keys", pane, "esc")
                result = until(
                    lambda: next(
                        (
                            message
                            for message in messages_in(profile)
                            if message.get("role") == "toolResult"
                            and message.get("toolName") == "clock_sleep"
                        ),
                        None,
                    ),
                    "the clock cancellation in the journal",
                    seconds=ESCAPE_LIMIT_MS / 1000,
                )
                if not result:
                    fail("Missing clock outcome")
                require(
                    result["details"]["status"] == "cancelled"
                    and result["details"]["elapsed_ms"] < ESCAPE_LIMIT_MS,
                    "Escape did not end the wait promptly",
                )
                require(
                    len(fixture.actions) == 1 and not fixture.reads,
                    "Escape was followed by another tool",
                )
            return
        if case in BACKGROUND_CASES:
            wait_for(pane, "FIXTURE_WATCH_STARTED")
            finish_background(pane, profile, fixture)
            return
        if case in WATCH_CASES:
            wait_for(pane, "FIXTURE_WATCH_DONE")
            verify_foreground_watch(fixture)
            return
        if case in TERMINAL_CASES:
            wait_for(pane, "FIXTURE_TERMINAL_DONE")
            verify_terminal(pane, profile, fixture)
            return
        if case in HEALTH_CASES:
            wait_for(pane, "FIXTURE_HEALTH_READY")
            require(fixture.health[-1]["ready"], "No ready health observation")
            minimum = 3 if case == "D04" else 1
            require(len(fixture.health) >= minimum, "Missing health observations")
            return
        until(lambda: fixture.answers, "the post-wait answer")
        if case == "D01":
            require(
                fixture.elapsed() - fixture.actions[0]["elapsedMs"] >= WAIT_CASE_MS,
                "The wait returned too early",
            )
        if case == "D02":
            require(
                [action["tool"] for action in fixture.actions]
                == ["clock_sleep", "read"],
                "File read did not follow the wait",
            )
            require(
                any("ready" in part for part in tool_results(fixture)),
                "The delayed file was unavailable",
            )
    finally:
        if file_timer is not None:
            file_timer.cancel()
            file_timer.join()


def verify_foreground_watch(fixture: PollFixture) -> None:
    """Check positive, negative, and partial coverage in the tool result."""
    results = "\n".join(tool_results(fixture))
    fragments = {
        "D05": ("requested match observed", "Access logs", "partial"),
        "D06": ("requested match observed", "Security events"),
        "D07": ("requested match observed", "First observed in security events"),
        "D08": ("requested match observed", "1 failed"),
        "D09": ("time budget reached", "no exact match in successful reads", "empty"),
        "D10": (
            "time budget reached",
            "Access logs",
            "exact match observed",
            "no conclusive read",
        ),
        "H03": ("requested match observed", "1 partial", "1 failed"),
    }[fixture.case]
    require(
        all(fragment in results for fragment in fragments),
        "Unexpected foreground watch coverage",
    )
    if fixture.case in {"D05", "D06"}:
        source = "access" if fixture.case == "D05" else "security"
        require(
            {read["source"] for read in fixture.reads} == {source},
            "The watch read an unrequested source",
        )
    require(
        all(f'vh_name="{HOST}"' in read["query"] for read in fixture.reads),
        "A watch omitted its exact load balancer",
    )


def verify_terminal(pane: str, profile: pathlib.Path, fixture: PollFixture) -> None:
    """Confirm the PTY identity, ordered input and output, and final status."""
    results = "\n".join(tool_results(fixture))
    ids = list(
        dict.fromkeys(re.findall(r"Terminal (terminal-[\w-]+) running", results))
    )
    if fixture.case == "D18":
        require(
            len(ids) == SECOND_TURN, "Expected two independently retained terminals"
        )
        herdr("run", pane, "/ps")
        wait_for(pane, "Terminal sessions")
        for terminal_id in ids:
            wait_for(pane, terminal_id)
        herdr("send-keys", pane, "esc")
        herdr("run", pane, f"/stop {ids[0]}")
        until(
            lambda: watch_completion(profile, ids[0]), "the selected terminal outcome"
        )
        require(
            not watch_completion(profile, ids[1]),
            "Stopping one terminal stopped the other",
        )
        fixture.replay.confirmed_exit_terminal = ids[1]
        return
    expected = {
        "D03": ("build failed", "exited with status 7"),
        "D13": ("echo:hello", "exited with status 0"),
        "D14": ("first", "second", "third", "exited with status 0"),
        "H05": ("answers:one,two", "exited with status 12"),
    }[fixture.case]
    require(len(ids) == 1, "Expected exactly one resumed PTY identity")
    require(
        all(fragment in results for fragment in expected),
        "Missing PTY output or exit status",
    )
    if fixture.case == "D14":
        for line in expected[:3]:
            require(
                len(re.findall(rf"(?m)^{line}$", results)) == 1, "Output was duplicated"
            )


def exercise_live(
    pane: str, profile: pathlib.Path, prompt: str, fixture: PollFixture
) -> Json:
    """Qualify the configured model family from observed actions and results."""
    submit_prompt(pane, profile, with_target(prompt, fixture.case))

    def assistant_finished() -> list[Json]:
        messages = messages_in(profile)
        if any(
            message.get("role") == "assistant" and message.get("stopReason") == "stop"
            for message in messages
        ):
            return messages
        return []

    messages = until(assistant_finished, "a complete live-model turn", seconds=105)
    calls = [
        block
        for message in messages
        if message.get("role") == "assistant"
        for block in message.get("content", [])
        if block.get("type") == "toolCall"
    ]
    results = [message for message in messages if message.get("role") == "toolResult"]
    case = fixture.case
    if case == "D01":
        require(
            any(
                result.get("toolName") == "clock_sleep"
                and result.get("details", {}).get("elapsed_ms", 0) >= WAIT_CASE_MS
                for result in results
            ),
            "The live model did not complete the requested wait",
        )
        require(
            any(
                text_content(message).strip() == "WAIT_DONE"
                for message in messages
                if message.get("role") == "assistant"
            ),
            "The live model did not return the requested reply",
        )
    elif case == "D07":
        verify_live_both_sources(profile, results)
    elif case == "H02":
        jobs = [
            result.get("details", {}).get("watchJobId")
            for result in results
            if result.get("details")
        ]
        job_id = next((job for job in jobs if job), None)
        if not job_id:
            return fail("The live model did not start a background watch")
        outcome = until(
            lambda: watch_completion(profile, job_id),
            "the live background watch outcome",
            seconds=40,
        )
        require(
            len(outcome) == 1
            and outcome[0]["details"]["watch"].get("status") == "matched"
            and outcome[0]["details"]["watch"].get("firstObserved")
            in {"access", "security"},
            "The live watch did not deliver the first match",
        )
    else:
        terminal_results = [
            result["details"]
            for result in results
            if result.get("toolName") == "write_stdin" and result.get("details")
        ]
        required_exit = 0 if case == "D13" else 12
        required_text = "echo:hello" if case == "D13" else "answers:one,two"
        require(
            any(result.get("exitCode") == required_exit for result in terminal_results),
            "Missing live terminal exit status",
        )
        require(
            required_text
            in "".join(result.get("output", "") for result in terminal_results),
            "Missing live terminal output",
        )
        require(
            len({result["session_id"] for result in terminal_results}) == 1,
            "Live model switched terminal IDs",
        )
    return {
        "tools": [call["name"] for call in calls],
        "toolResults": len(results),
        "assertions": "passed",
    }


def verify_live_both_sources(profile: pathlib.Path, results: list[Json]) -> None:
    """Verify both sources whether the model waited in-turn or yielded the watch."""

    def matched(watch: Json) -> bool:
        return (
            watch.get("status") == "matched"
            and watch.get("firstObserved") in {"access", "security"}
            and all(
                watch.get("sources", {}).get(source, {}).get("firstObservedAt")
                for source in ("access", "security")
            )
        )

    if any(matched(result.get("details", {}).get("watch") or {}) for result in results):
        return
    job_id = next(
        (
            result["details"]["watchJobId"]
            for result in results
            if result.get("details", {}).get("watchJobId")
        ),
        None,
    )
    if not job_id:
        fail("The live model did not start a two-source watch")
    outcome = until(
        lambda: watch_completion(profile, job_id),
        "the live two-source background watch",
        seconds=40,
    )
    require(
        len(outcome) == 1 and matched(outcome[0]["details"]["watch"]),
        "The live watch did not complete both sources",
    )


def with_target(prompt: str, case: str) -> str:
    """Supply the inputs needed to run the frozen prompt in isolation."""
    if case == "H05":
        return prompt + " Use the two fixture inputs in answers.txt."
    if case in WATCH_CASES or case in INTEGRATION_WATCHES:
        target = f"Fixture namespace {NAMESPACE}, HTTP load balancer {BALANCER}."
        if case not in {"D06", "H02"}:
            target += f" Fixture request ID {REQUEST}."
        return prompt + " " + target
    return prompt


def certificate(directory: pathlib.Path) -> None:
    """Create a one-day certificate limited to the loopback fixture."""
    openssl = shutil.which("openssl")
    if not openssl:
        fail("OpenSSL is required for the loopback fixture")
    subprocess.run(  # noqa: S603 - resolved executable and fixed fixture arguments
        [
            openssl,
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-keyout",
            str(directory / "key.pem"),
            "-out",
            str(directory / "certificate.pem"),
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )


def prepare_workspace(
    cwd: pathlib.Path, private: pathlib.Path, fixture: PollFixture
) -> None:
    """Seed the local program, its input file, or its loopback certificate."""
    case = fixture.case
    if case in CASE_SCRIPTS:
        name, content = CASE_SCRIPTS[case]
        script = cwd / name
        script.write_text(f"#!/bin/sh\n{content}\n")
        script.chmod(0o700)
    if case == "H05":
        (cwd / "answers.txt").write_text("".join(fixture.spec["input"]))
    if case in HEALTH_CASES:
        shutil.copyfile(private / "certificate.pem", cwd / "fixture-ca.pem")


def configure_profile(
    args: argparse.Namespace,
    private: pathlib.Path,
    fixture: PollFixture,
) -> tuple[pathlib.Path, pathlib.Path, dict[str, str], list[str]]:
    """Configure isolated startup and link configured LiteLLM only for live cases."""
    profile, cwd, env, launch = make_profile(
        private,
        fixture,
        args.binary,
        "deterministic",
        private,
        None,
        scripted_family=True,
    )
    tool_option = launch.index("--tools")
    del launch[tool_option : tool_option + 2]
    config_path = profile / "config/agent/config.yml"
    config = json.loads(config_path.read_text())
    config["context"] = {"loadingMode": args.loading}
    if args.case == "I03":
        config["context"]["loadingMode"] = "eager"
        launch.extend(["--tools", "xcsh_api,task,clock_sleep,poll"])
    if args.case == "I07":
        seed_managed_context(profile)
    if args.async_enabled is not None:
        config["async"] = {"enabled": args.async_enabled}
    if args.live_model_dir:
        require(
            args.case in LIVE_CASES,
            "Select a supported live representative case",
        )
        models = config_path.with_name("models.yml")
        models.unlink()
        models.symlink_to((args.live_model_dir / "models.yml").resolve(strict=True))
        audits = config_path.parent / "litellm-audit"
        for receipt_directory in (args.live_model_dir / "litellm-audit").iterdir():
            if receipt_directory.is_dir():
                (audits / receipt_directory.name).symlink_to(
                    receipt_directory.resolve()
                )
    write_json(config_path, config)
    if args.live_model_dir and args.case == "I01":
        env["XCSH_BACKGROUND_OUTCOME_TRACE"] = str(
            private / "watch-payload-counts.jsonl"
        )
    if not fixture.workspace_active:
        env.update(
            XCSH_API_URL=fixture.urls["context-a"],
            XCSH_API_TOKEN=fixture.state.tokens["context-a"],
            XCSH_NAMESPACE=NAMESPACE,
        )
    return profile, cwd, env, launch


def write_launch_script(
    private: pathlib.Path,
    cwd: pathlib.Path,
    env: dict[str, str],
    launch: list[str],
) -> tuple[pathlib.Path, str, str]:
    """Keep profile settings out of pane input and identify the owned process."""
    command = (
        "cd "
        + shlex.quote(str(cwd))
        + " && "
        + shlex.join(
            [
                "env",
                "-i",
                *[f"{key}={value}" for key, value in env.items()],
                *launch,
            ]
        )
    )
    # Keep the shell command and profile secrets out of the pane input and receipt.
    launch_file = private / "launch.sh"
    run_id = uuid.uuid4().hex
    start_marker = "XCSH_FIXTURE_START_" + run_id
    exit_marker = "XCSH_FIXTURE_EXIT_" + run_id
    launch_file.write_text(
        "printf '%s\\n' "
        + shlex.quote(start_marker)
        + "\n"
        + command
        + "\nprintf '%s\\n' "
        + shlex.quote(exit_marker)
        + "\n"
    )
    return launch_file, start_marker, exit_marker


def exercise_baseline(pane: str, profile: pathlib.Path, fixture: PollFixture) -> None:
    """Confirm one empty read and capture the installed tool exposure."""
    submit_prompt(
        pane,
        profile,
        f"Check access logs once for {REQUEST} on {BALANCER} in {NAMESPACE}.",
    )
    wait_for(pane, "FIXTURE_INITIAL_EMPTY")
    fixture.replay.phase = 2
    submit_prompt(
        pane,
        profile,
        "Keep checking both sources every 30 seconds and let me keep working.",
    )
    wait_for(pane, "FIXTURE_BASELINE_NO_WATCH")
    require(
        len(fixture.reads) == 1 and fixture.reads[0]["records"] == 0,
        "Baseline must show one empty read",
    )
    require(
        any(
            '"logs":[]' in part.replace(" ", "")
            for item in fixture.schemas
            for part in item["results"]
        ),
        "Missing baseline tool result",
    )
    require(
        not any(item["apiWatch"] for item in fixture.schemas),
        "Baseline unexpectedly exposed the watch",
    )


def replay(args: argparse.Namespace) -> Json:
    """Exercise the installed application and report sanitized observations."""
    require(
        os.environ.get("HERDR_ENV") == "1", "Run the replay in a managed Herdr pane"
    )
    case = load_cases().get(args.case) or load_integration_cases().get(args.case)
    prompt = case["prompt"] if case else ""
    scope = args.scope or (
        "general"
        if args.case in {"I03", "I04", "I07"}
        else "tenant"
        if args.case in WATCH_CASES
        or args.case in INTEGRATION_WATCHES
        or args.case == "baseline"
        else "general"
    )
    with tempfile.TemporaryDirectory(
        prefix="xcsh-poll-replay-", dir=args.scratch
    ) as directory:
        private = pathlib.Path(directory)
        certificate(private)
        fixture = PollFixture(private, private, scope, args.case)
        try:
            profile, cwd, env, launch = configure_profile(args, private, fixture)
            prepare_workspace(cwd, private, fixture)
            launch_file, start_marker, exit_marker = write_launch_script(
                private, cwd, env, launch
            )
            live_result = None
            integration = None
            herdr("run", args.pane, shlex.join(["/bin/sh", str(launch_file)]))
            try:
                wait_for(args.pane, start_marker)
                wait_for(args.pane, "idle", 25_000)
                if args.live_model_dir:
                    # The idle footer is visible while model discovery still blocks input.
                    until(
                        lambda: (
                            "Anthropic · LiteLLM"
                            in herdr("read", args.pane, "--source", "visible")
                        ),
                        "the qualified LiteLLM family",
                        seconds=40,
                    )
                if scope == "tenant" or args.case in INTEGRATION_WATCHES:
                    herdr("run", args.pane, f"/namespace {NAMESPACE}")
                    wait_for(args.pane, f"127:{NAMESPACE}")
                fixture.replay.started = time.monotonic()
                fixture.replay.phase = 1
                if args.case == "baseline":
                    exercise_baseline(args.pane, profile, fixture)
                elif args.live_model_dir:
                    live_result = (
                        exercise_live_compound(args.pane, profile, prompt, fixture)
                        if args.case == "I01"
                        else exercise_live(args.pane, profile, prompt, fixture)
                    )
                elif args.case in INTEGRATION_WATCHES:

                    def reopen() -> None:
                        nonlocal exit_marker
                        journal = session_files(profile)[-1]
                        exit_fixture(args.pane, exit_marker)
                        resumed = launch[:]
                        if "--context" in resumed:
                            option = resumed.index("--context")
                            del resumed[option : option + 2]
                        resumed.extend(["--session", str(journal)])
                        script, started, exit_marker = write_launch_script(
                            private, cwd, env, resumed
                        )
                        herdr("run", args.pane, shlex.join(["/bin/sh", str(script)]))
                        wait_for(args.pane, started)
                        wait_for(args.pane, "idle", 25_000)

                    integration = exercise_integration(
                        args.pane,
                        profile,
                        prompt,
                        fixture,
                        baseline=args.baseline_integration,
                        reopen=reopen,
                    )
                else:
                    exercise_case(args.pane, profile, cwd, prompt, fixture)
                return {
                    "case": args.case,
                    "scope": scope,
                    "async": args.async_enabled,
                    "providerRequests": fixture.schemas,
                    "telemetry": [
                        {key: value for key, value in read.items() if key != "at"}
                        for read in fixture.reads
                    ],
                    "live": live_result,
                    "integration": integration,
                    "health": fixture.health,
                    "actions": fixture.actions,
                    "journalToolResults": sum(
                        message.get("role") == "toolResult"
                        for message in messages_in(profile)
                    ),
                }
            except (AcceptanceError, subprocess.CalledProcessError):
                if not args.live_model_dir:
                    print(
                        json.dumps(
                            {
                                "case": args.case,
                                "actions": [
                                    action["tool"] for action in fixture.actions
                                ],
                                "results": tool_results(fixture)[-4:],
                                "answers": fixture.answers[-4:],
                                "telemetryReads": len(fixture.reads),
                                "healthReads": len(fixture.health),
                            }
                        ),
                        file=sys.stderr,
                    )
                raise
            finally:
                exit_fixture(args.pane, exit_marker)
                if fixture.replay.confirmed_exit_terminal:
                    outcomes = watch_completion(
                        profile, fixture.replay.confirmed_exit_terminal
                    )
                    require(
                        len(outcomes) == 1
                        and outcomes[0]["details"]["status"] == "cancelled",
                        "Confirmed exit did not cancel and record the remaining terminal",
                    )
        finally:
            fixture.release_late_request.set()
            fixture.release_task.set()
            fixture.close()


def main() -> None:
    """Parse replay arguments and print the receipt."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=pathlib.Path, required=True)
    parser.add_argument("--scratch", type=pathlib.Path, required=True)
    parser.add_argument(
        "--pane", required=True, help="ID of a caller-owned idle Herdr pane"
    )
    parser.add_argument(
        "--case",
        choices=("baseline", *load_cases(), *load_integration_cases()),
        required=True,
    )
    parser.add_argument(
        "--baseline-integration",
        action="store_true",
        help="Expect v27.1.0 to omit watch injection.",
    )
    parser.add_argument("--scope", choices=("general", "tenant"))
    parser.add_argument(
        "--loading", choices=("progressive", "eager"), default="progressive"
    )
    parser.add_argument(
        "--async", dest="async_enabled", action=argparse.BooleanOptionalAction
    )
    parser.add_argument(
        "--live-model-dir",
        type=pathlib.Path,
        help="Use the configured LiteLLM model files on the managed MacBook",
    )
    args = parser.parse_args()
    args.binary = args.binary.resolve(strict=True)
    print(json.dumps(replay(args), indent=2))


if __name__ == "__main__":
    main()
