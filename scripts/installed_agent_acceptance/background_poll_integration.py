"""Compound Herdr replays and sanitized provider evidence."""

from __future__ import annotations

import json
import time
import uuid
from typing import TYPE_CHECKING

from .background_poll_driver import (
    herdr,
    submit_prompt,
    tool_results,
    until,
    wait_for,
    watch_completion,
    with_target,
)
from .background_poll_fixture import (
    CONCURRENT_CASES,
    NAMED_LOAD_BALANCER,
    SECOND_TURN,
    THIRD_TURN,
)
from .common import CONTEXT_A, CONTEXT_B, CONTEXT_IDS, Json, fail, require, write_json
from .profiles import messages_in, persisted_entries, session_files

if TYPE_CHECKING:
    import pathlib
    from collections.abc import Callable

    from .background_poll_fixture import PollFixture

D11_OVERLAP_DELAY_SECONDS = 23
CADENCE_BOUNDS_MS = (29_800, 31_500)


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
    if not job_id:
        return fail("The live model did not start the background watch")
    require(
        fixture.integration.named_reads,
        "The live model did not read the named load balancer",
    )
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
            fixture.integration.task_started.wait(15),
            "The task did not reach its independent provider request",
        )
        wait_for(pane, "2 jobs running")
        herdr("run", pane, f"/stop {fixture.replay.job_id}")
        stopped = until(
            lambda: watch_completion(profile, fixture.replay.job_id),
            "the watch stop receipt",
        )
        require(len(stopped) == 1, "Expected one watch stop receipt")
        fixture.integration.release_task.set()
        until(
            lambda: "FIXTURE_TASK_FOLLOWUP" in fixture.answers,
            "the independent task follow-up",
            seconds=30,
        )
        return
    other_id = fixture.integration.other_job
    if not other_id:
        fail("Missing second job ID")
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
        until(
            lambda: fixture.integration.named_reads, "a named read at the narrow width"
        )
        herdr("resize", "--pane", pane, "--direction", "right", "--amount", "0.08")
        until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "read-only operations")
        require(
            set(fixture.integration.trace_reads) == {"access", "security"},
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


def start_overlapping_turns(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Keep the scheduled read independent of both intervening turns."""
    require(
        fixture.integration.named_reads
        == [{"path": NAMED_LOAD_BALANCER, "credentialMatches": True}],
        "Expected one authorized GET of the named load balancer",
    )
    fixture.replay.phase = SECOND_TURN
    submit_prompt(pane, profile, "Reply with WORKING.")
    until(lambda: "WORKING" in fixture.answers, "the independent second turn")
    wait_for_idle_answer(profile, 1)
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


def drive_active_watch(
    pane: str, profile: pathlib.Path, fixture: PollFixture, screen: str
) -> None:
    """Exercise the case's independent action while the watch is owned."""
    case = fixture.case
    if case == "I01":
        start_overlapping_turns(pane, profile, fixture)
    elif case in CONCURRENT_CASES:
        exercise_concurrent_job(pane, profile, fixture)
    elif case == "I11":
        exercise_read_only_tools(pane, profile, fixture)
    elif case in {"I05", "I06", "I07"}:
        require(fixture.integration.late_request.wait(15), "No in-flight fixture read")
        if case == "I05":
            herdr("run", pane, "/namespace poll-other")
            wait_for(pane, "127:poll-other")
        else:
            if case == "I07":
                herdr("run", pane, "/tenant --operating")
                wait_for(pane, "127:default")
                fixture.integration.release_late_request.set()
                return
            herdr("run", pane, f"/context activate {CONTEXT_B}")
            until(
                lambda: any(
                    entry.get("contextName") == CONTEXT_IDS["context-b"]
                    for entry in persisted_entries(profile)
                ),
                "activation of the second context",
            )
            herdr("run", pane, f"/context activate {CONTEXT_A}")
        fixture.integration.release_late_request.set()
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


def verify_watch_outcome(
    pane: str, profile: pathlib.Path, fixture: PollFixture, job_id: str
) -> int | None:
    """Verify the journal, coverage, and evidence of completion during the active turn."""
    case = fixture.case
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
    if case == "I08":
        require(not fixture.reads, "A read dispatched after credential rotation")
    if case in scope_changes and watch["status"] == "scope_changed":
        require(
            watch == {"status": "scope_changed"}, "Old scope facts entered the journal"
        )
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

    return cadence


def verify_provider_delivery(fixture: PollFixture, job_id: str, baseline: bool) -> int:
    """Check the outgoing model request after the admitted tool batch."""
    case = fixture.case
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
    return len(requests)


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
    wait_for_idle_answer(profile, 0)
    job_id = until(lambda: fixture.replay.job_id, "the watch ID")
    screen = herdr("read", pane, "--source", "visible")
    composer_status = (
        "2 jobs running" if case in CONCURRENT_CASES else "Telemetry watch "
    ) in screen
    if not baseline:
        require(composer_status, "Missing active watch progress by the composer")
    drive_active_watch(pane, profile, fixture, screen)
    if case == "I07":
        return finish_delegated_watch(pane, profile, fixture)
    cadence = verify_watch_outcome(pane, profile, fixture, job_id)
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

    return {
        "composerStatus": composer_status,
        "outcomeRequests": verify_provider_delivery(fixture, job_id, baseline),
        "cadenceMs": cadence,
    }
