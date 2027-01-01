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
    wait_for_prompt_ready,
    watch_completion,
    with_target,
)
from .background_poll_fixture import (
    CERTIFICATE_CASES,
    CONCURRENT_CASES,
    NAMED_LOAD_BALANCER,
    OVERLAP_CASES,
    SECOND_TURN,
    THIRD_TURN,
)
from .common import (
    CONTEXT_A,
    CONTEXT_B,
    CONTEXT_IDS,
    Json,
    fail,
    require,
    text_content,
    write_json,
)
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

    start = (
        with_target(prompt, fixture.case)
        + f" First use xcsh_api to GET the named resource at {NAMED_LOAD_BALANCER}."
        + " Then start one background telemetry watch on access logs and security events with match all,"
        + " checks 30 seconds apart, and a 90-second budget."
        + " End this turn once the watch starts. I will send separate follow-up turns."
    )
    submit_prompt(pane, profile, start)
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
    second_prompt = (
        "Use clock_curr_time to report the current UTC time."
        if fixture.case == "J01"
        else "Reply with WORKING."
    )
    submit_prompt(pane, profile, second_prompt)
    wait_for_idle_answer(profile, 1, seconds=20)
    if fixture.case == "J01":
        require(
            any(
                message.get("toolName") == "clock_curr_time"
                for message in messages_in(profile)
            ),
            "The independent live clock read was absent",
        )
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
    wait_for(pane, "Current session · 2 running")
    wait_for(pane, other_id)
    wait_for(pane, fixture.replay.job_id)
    if fixture.case in CERTIFICATE_CASES:
        marker = "Stop observation with /stop"
        if marker not in herdr("read", pane, "--source", "visible"):
            herdr("send-keys", pane, "pagedown")
        wait_for(pane, marker)
    herdr("send-keys", pane, "esc")
    wait_for_prompt_ready(pane)
    if fixture.case == "J06":
        fixture.integration.release_task.set()
        until(
            lambda: "FIXTURE_CERTIFICATE_FOLLOWUP" in fixture.answers,
            "the certificate outcome and follow-up",
        )
        require(
            any(
                entry.get("customType") == "async-result"
                and (entry.get("details") or {}).get("jobId") == other_id
                for entry in persisted_entries(profile)
            ),
            "The established certificate completion was not persisted",
        )
        require(
            not any(
                request["method"] in {"PUT", "PATCH", "DELETE"}
                or (
                    request["method"] == "POST"
                    and request["path"].startswith("/api/config/")
                )
                for request in fixture.events.requests
            ),
            "Certificate observation dispatched a configuration write",
        )
    elif fixture.case == "I02":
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
        if fixture.case == "J02":
            until(
                lambda: any(
                    action["tool"] == "write_stdin" for action in fixture.actions
                ),
                "terminal input dispatch",
            )
            herdr("run", pane, f"/stop {fixture.replay.job_id}")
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
        fixture.case == "J02" or not watch_completion(profile, fixture.replay.job_id),
        "Settling the other job stopped the watch",
    )
    fixture.integration.release_late_request.set()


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
            "Use xcsh_api to read the named poll-lb object and trace req-exact in poll-fixture.",
        )
        until(
            lambda: fixture.integration.named_reads, "a named read at the narrow width"
        )
        require(
            fixture.integration.late_request.wait(15),
            "No in-flight trace to overlap with the resize",
        )
        herdr("resize", "--pane", pane, "--direction", "right", "--amount", "0.08")
        fixture.integration.release_late_request.set()
        until(lambda: "FIXTURE_NEXT_DONE" in fixture.answers, "read-only operations")
        require(
            set(fixture.integration.trace_reads) == {"access", "security"},
            "The request trace omitted a source",
        )
        wait_for_idle_answer(profile, 1)
        fixture.replay.phase = THIRD_TURN
        submit_prompt(
            pane,
            profile,
            "Review the saved TLS settings of poll-lb in poll-fixture. Configuration only.",
        )
        until(
            lambda: any(
                message.get("toolName") == "tls_audit" and not message.get("isError")
                for message in messages_in(profile)
            ),
            "the saved TLS audit report",
        )
    finally:
        fixture.integration.release_late_request.set()
        herdr("close", sibling)


def enable_fixture_delegation(profile: pathlib.Path) -> None:
    """Enable managed-tenant discovery on the fixture's stored operating profile."""
    saved = (
        profile / "xdg-config/xcsh/login-profiles" / f"{CONTEXT_IDS['context-a']}.json"
    )
    context = json.loads(saved.read_text())
    context["delegatedAccess"] = True
    write_json(saved, context)


def rotate_fixture_credential(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Reapply the current profile after rotating just the fixture credential."""
    file = (
        profile / "xdg-config/xcsh/login-profiles" / f"{CONTEXT_IDS['context-a']}.json"
    )
    saved = json.loads(file.read_text())
    token = "synthetic-rotated-" + uuid.uuid4().hex
    saved["apiToken"] = token
    fixture.state.tokens["context-a"] = token
    write_json(file, saved)
    herdr("run", pane, f"/login activate {CONTEXT_A}")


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
    second_prompt = (
        "Report the current UTC time."
        if fixture.case == "J01"
        else "Reply with WORKING."
    )
    submit_prompt(pane, profile, second_prompt)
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


def check_context_switch_in_turn(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Activate and read each fixture context during one provider turn."""
    require(
        fixture.integration.late_request.wait(15),
        "No old read to hold during context selection",
    )
    fixture.replay.phase = SECOND_TURN
    submit_prompt(
        pane,
        profile,
        f"Use xcsh_login to activate {CONTEXT_B}, read poll-lb, then activate {CONTEXT_A} and read poll-lb again.",
    )
    until(
        lambda: len(fixture.integration.named_reads) == SECOND_TURN,
        "two scoped named reads",
    )
    fixture.integration.release_late_request.set()
    require(
        [
            row["endpoint"]
            for row in fixture.integration.named_reads
            if row["credentialMatches"]
        ]
        == ["context-b", "context-a"],
        "A named read used the wrong admitted context",
    )
    wait_for_idle_answer(profile, 1)


def exercise_two_watches(
    pane: str, profile: pathlib.Path, fixture: PollFixture
) -> None:
    """Cancel the delayed watch and verify that the partial watch continues at a smaller width."""
    second = fixture.integration.other_job
    if not second:
        fail("Missing the partial watch")
    wait_for(pane, "2 jobs running")
    herdr("run", pane, f"/stop {fixture.replay.job_id}")
    split = json.loads(
        herdr("split", "--pane", pane, "--direction", "right", "--no-focus")
    )
    sibling = split["result"]["pane"]["pane_id"]
    try:
        until(
            lambda: any(
                line.strip().startswith("Telemetry watch ")
                for line in herdr("read", pane, "--source", "visible").splitlines()
            ),
            "the remaining watch's compact progress",
        )
        outcomes = until(
            lambda: watch_completion(profile, second), "the partial watch timeout"
        )
        require(len(outcomes) == 1, "Expected one partial watch terminal outcome")
        result = outcomes[0]["details"]["watch"]
        require(
            result["status"] == "timeout"
            and result["sources"]["access"]["partial"] > 0,
            "Partial coverage was lost",
        )
        require(
            all("req-partial" in read["query"] for read in fixture.reads),
            "The stopped delayed watch dispatched a telemetry request",
        )
    finally:
        herdr("close", sibling)


def drive_active_watch(
    pane: str, profile: pathlib.Path, fixture: PollFixture, screen: str
) -> None:
    """Exercise the case's independent action while the watch is owned."""
    case = fixture.case
    if case in OVERLAP_CASES:
        start_overlapping_turns(pane, profile, fixture)
    elif case in CONCURRENT_CASES:
        exercise_concurrent_job(pane, profile, fixture)
    elif case == "I11":
        exercise_read_only_tools(pane, profile, fixture)
    elif case == "J03":
        check_context_switch_in_turn(pane, profile, fixture)
    elif case == "J05":
        exercise_two_watches(pane, profile, fixture)
    elif case == "J04":
        require(
            fixture.integration.late_request.wait(15),
            "No held read to cross the session boundary",
        )
        herdr("run", pane, "/new")
        wait_for(pane, "Confirm change")
        herdr("send-keys", pane, "down", "enter")
        until(
            lambda: watch_completion(profile, fixture.replay.job_id),
            "the stopped owner journal",
        )
        fixture.integration.release_late_request.set()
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
            herdr("run", pane, f"/login activate {CONTEXT_B}")
            until(
                lambda: any(
                    entry.get("contextName") == CONTEXT_IDS["context-b"]
                    for entry in persisted_entries(profile)
                ),
                "activation of the second context",
            )
            herdr("run", pane, f"/login activate {CONTEXT_A}")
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
    scope_changes = {"I05", "I06", "I08", "J03"}
    expected = (
        "cancelled"
        if case in {"I03", "J02", "J04", "J05"}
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

    if case in OVERLAP_CASES:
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
        if case == "J01":
            require(
                all(
                    'req_path="/poll/exact"' in read["query"] for read in fixture.reads
                ),
                "The watch did not use the exact held-out path",
            )
            require(
                any(action["tool"] == "clock_curr_time" for action in fixture.actions),
                "The independent clock read was absent",
            )
    else:
        cadence = None

    return cadence


def verify_provider_delivery(fixture: PollFixture, job_id: str, baseline: bool) -> int:
    """Check the outgoing model request after the admitted tool batch."""
    case = fixture.case
    requests = [schema for schema in fixture.schemas if schema["watchOutcomes"]]
    expected_count = int(
        not baseline
        and case
        in OVERLAP_CASES
        | {"I02", "I03", "I04", "I09", "I11", "I12", "J02", "J05", "J06"}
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
    if case == "J05" and expected_count:
        require(
            fixture.integration.other_job in requests[0]["watchOutcomes"][0],
            "The partial watch was omitted",
        )
    if case in OVERLAP_CASES and expected_count:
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
    request_from_saved_journal: Callable[[], None],
) -> Json:
    """Check the provider request and owning journal alongside the composer."""
    case = fixture.case
    start_prompt = (
        "Start a bounded background telemetry watch for req-exact."
        if case in {"I11", "J06"}
        else prompt
    )
    submit_prompt(pane, profile, with_target(start_prompt, case))
    wait_for(pane, "FIXTURE_WATCH_STARTED")
    wait_for_idle_answer(profile, 0)
    job_id = until(lambda: fixture.replay.job_id, "the watch ID")
    screen = herdr("read", pane, "--source", "visible")
    composer_status = (
        "2 jobs running" if case in CONCURRENT_CASES | {"J05"} else "Telemetry watch "
    ) in screen
    if not baseline:
        require(composer_status, "Missing active watch progress by the composer")
    drive_active_watch(pane, profile, fixture, screen)
    if case == "I07":
        return finish_delegated_watch(pane, profile, fixture)
    cadence = verify_watch_outcome(pane, profile, fixture, job_id)
    if case not in {"I03", "I10", "J02"}:
        count = len(fixture.schemas)
        fixture.replay.phase = 4 if case in OVERLAP_CASES else THIRD_TURN
        if case == "I11":
            wait_for_idle_answer(profile, THIRD_TURN - 1)
        submit_prompt(pane, profile, "Reply to this follow-up.")
        until(lambda: len(fixture.schemas) > count, "the next provider request")
    if case in {"I12", "J06"}:
        wait_for_idle_answer(profile, SECOND_TURN if case == "J06" else 1)
        before_reopen = len(fixture.schemas)
        herdr("run", pane, "/resume")
        wait_for(pane, "Resume tenant session")
        journals = session_files(profile)
        require(len(journals) == 1, "Expected one saved tenant journal")
        wait_for(pane, journals[0].stem.rsplit("_", 1)[-1])
        herdr("send-keys", pane, "down", "enter")

        def rendered_once() -> bool:
            screen = herdr("read", pane, "--source", "visible")
            return (
                sum(
                    job_id in line and "match observed" in line
                    for line in screen.splitlines()
                )
                == 1
            )

        until(rendered_once, "one replayed outcome in the reopened viewport")
        request_from_saved_journal()
        require(
            len(fixture.schemas) == before_reopen + 1,
            "Expected one request from the saved journal",
        )
        require(
            any(
                text_content(message) == "Reply after reopening."
                for message in messages_in(profile)
                if message.get("role") == "user"
            ),
            "The resumed request was not attached to the owning journal",
        )
        require(
            len(watch_completion(profile, job_id)) == 1
            and session_files(profile) == journals,
            "The historical outcome or restored journal was duplicated",
        )

    return {
        "composerStatus": composer_status,
        "outcomeRequests": verify_provider_delivery(fixture, job_id, baseline),
        "cadenceMs": cadence,
    }
