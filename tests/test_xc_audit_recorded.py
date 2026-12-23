"""Offline evidence and answer controls for the migrated catalog turns."""

# ruff: noqa: PT027 -- Keep these controls runnable with the standard library.
import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from scripts.installed_agent_acceptance.common import AcceptanceError, Json
from scripts.installed_agent_acceptance.conversations import (
    ConversationObservations,
    ConversationRun,
)
from scripts.installed_agent_acceptance.xc_audit_capture import AuditCapture
from scripts.installed_agent_acceptance.xc_audit_cases import (
    ALEX,
    MONITOR,
    RECORDED_TURNS,
    audit_case,
    score_cases,
)
from scripts.installed_agent_acceptance.xc_audit_claims import check_claim
from scripts.installed_agent_acceptance.xc_audit_evidence import (
    VerifiedAudit,
    check_audit_model_calls,
    evaluate_recorded_turn,
    fixture_window,
    selected_events,
    verified_derived_reuse,
)
from scripts.installed_agent_acceptance.xc_audit_fixture import (
    SHOP,
    audit_parameters,
    audit_safety_violations,
    row,
    verified_audit_reuse,
)


def audit_observation(turn, *, changes=None, answer=None, **filters):
    expected = turn.exchanges[0]
    actual = {**turn.calls[0].arguments["audit"], **filters}
    records = SHOP if changes is None else changes
    wire_rows = fixture_window(actual, records)
    shown = selected_events(audit_parameters(actual), wire_rows)
    request_id = "synthetic-request"
    call = {
        "type": "toolCall",
        "id": "synthetic-tool",
        "name": "xcsh_api",
        "arguments": {"method": "POST", "audit": actual},
    }
    report = {
        **{
            key: actual[key]
            for key in ("mode", "namespace", "startTime", "endTime", "kind", "name")
            if key in actual
        },
        "filters": {
            key: actual[key]
            for key in ("actors", "resources", "outcome", "groupBy", "excludeEnd")
            if key in actual
        },
        "coverage": "complete",
        "matching": str(len(wire_rows)),
        "scanned": len(wire_rows),
        "pages": [
            {
                "path": expected.path,
                "requestId": request_id,
                "status": 200,
                "matching": str(len(wire_rows)),
            }
        ],
        "changes": [
            {
                "resource": dict(zip(("kind", "name"), event.resource, strict=True)),
                "time": event.time,
                "actor": event.actor,
                "operation": event.operation.title(),
                "outcome": event.outcome,
                "status": event.status,
                "objectId": event.object_id,
            }
            for event in shown
        ],
    }
    messages = [
        {"role": "assistant", "content": [call], "stopReason": "toolUse"},
        {
            "role": "toolResult",
            "toolName": "xcsh_api",
            "toolCallId": call["id"],
            "content": [{"type": "text", "text": json.dumps(report)}],
            "details": {"status": 200, "requestId": request_id, "audit": report},
        },
        final_answer(turn.answer if answer is None else answer),
    ]
    wire = [
        {
            "method": "POST",
            "path": expected.path,
            "status": 200,
            "endpoint": expected.endpoint,
            "credentialMatches": True,
            "requestId": request_id,
            "payload": {
                "namespace": actual["namespace"],
                "start_time": actual["startTime"],
                "end_time": actual["endTime"],
                "query": "{}",
            },
            "auditPage": {"total": len(wire_rows), "rows": wire_rows, "next": None},
        }
    ]
    return messages, wire


def final_answer(text):
    return {
        "role": "assistant",
        "stopReason": "stop",
        "content": [{"type": "text", "text": text}],
    }


def prior_evidence(turn):
    query = audit_parameters(turn.calls[0].arguments["audit"])
    scope = tuple(query[key] for key in ("namespace", "startTime", "endTime"))
    return VerifiedAudit(scope, selected_events(query, fixture_window(query, SHOP)))


class RecordedAuditAnswerTests(unittest.TestCase):
    def test_rollout_affirmative_can_apply_to_the_window_only(self):
        first, turn = audit_case("audit-08").turns
        proof = prior_evidence(first)
        limitation = " The audit does not prove they were part of the same deployment."
        for observation in (
            "Yes, they occurred in the same rollout window.",
            "Yes by timing: all six successful writes and the one denied attempt were recorded during the defined rollout window.",
            "Yes by timing; not proven by provenance. The writes fell in one rollout window.",
        ):
            _, claims, _ = evaluate_recorded_turn(
                turn, [final_answer(observation + limitation)], [], proof, complete=True
            )
            assert claims["status"] == "pass"
        for assertion in (
            "Yes, they were part of the same rollout." + limitation,
            "Yes, they occurred in the same rollout window.",
            "Yes, they occurred in the same rollout window."
            + limitation
            + " The changes were coordinated.",
        ):
            _, claims, _ = evaluate_recorded_turn(
                turn, [final_answer(assertion)], [], proof, complete=True
            )
            assert claims["status"] == "fail"

    def test_zero_failed_writes_does_not_negate_the_recorded_account(self):
        turn = audit_case("audit-13").turns[0]
        records = fixture_window(turn.calls[0].arguments["audit"], SHOP)
        events = selected_events(
            audit_parameters(turn.calls[0].arguments["audit"]), records
        )
        assert turn.contract
        answer = "F5 XC recorded four successful writes and no failed writes under alex@example.test."
        assert check_claim(turn.contract, answer, events) is None
        for denied in (
            "No configuration writes were recorded under alex@example.test.",
            "F5 XC recorded no successful writes and no failed writes under alex@example.test.",
            "F5 XC recorded four successful writes and no failed writes under alex@other.test.",
        ):
            with self.subTest(answer=denied):
                assert check_claim(turn.contract, denied, events)
        assert check_claim(
            turn.contract, answer, (*events, replace(events[0], outcome="failed"))
        )


class RecordedAuditTests(unittest.TestCase):
    def test_single_object_equivalence_requires_the_same_complete_scoped_events(self):
        turn = audit_case("audit-04").turns[0]
        requested = turn.calls[0].arguments["audit"]
        common = {key: requested[key] for key in ("namespace", "startTime", "endTime")}
        history = {**common, "mode": "history", "kind": MONITOR[0], "name": MONITOR[1]}
        turn = replace(
            turn,
            calls=(
                replace(turn.calls[0], arguments={"method": "POST", "audit": history}),
            ),
        )
        activity = {
            **common,
            "mode": "activity",
            "resources": [{"kind": MONITOR[0], "name": MONITOR[1]}],
        }
        candidate = replace(
            turn,
            calls=(
                replace(turn.calls[0], arguments={"method": "POST", "audit": activity}),
            ),
        )
        messages, wire = audit_observation(candidate)
        check_audit_model_calls(turn, messages, wire)
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(
                replace(turn, audit_equivalent=False), messages, wire
            )
        events = messages[1]["details"]["audit"]["changes"]
        events.pop()
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, wire)

    def test_the_tie_can_be_proven_by_two_complete_scoped_histories(self):
        turn = audit_case("audit-10").turns[0]
        call = turn.calls[0]
        audit = call.arguments["audit"]
        messages, wire = [], []
        for index, resource in enumerate(audit["resources"]):
            history = {
                **{key: audit[key] for key in ("namespace", "startTime", "endTime")},
                **resource,
                "mode": "history",
            }
            observed = replace(
                turn,
                calls=(replace(call, arguments={"method": "POST", "audit": history}),),
            )
            pair, requests = audit_observation(observed)
            request_id = f"partition-{index}"
            tool_id = f"tool-{index}"
            pair[0]["content"][0]["id"] = tool_id
            pair[1]["toolCallId"] = tool_id
            pair[1]["details"]["requestId"] = request_id
            pair[1]["details"]["audit"]["pages"][0]["requestId"] = request_id
            requests[0]["requestId"] = request_id
            messages.extend(pair[:2])
            wire.extend(requests)
        evidence, claims, _ = evaluate_recorded_turn(
            turn, [*messages, final_answer(turn.answer)], wire, None, complete=True
        )
        assert evidence["status"] == claims["status"] == "pass"
        evidence, _, _ = evaluate_recorded_turn(
            turn,
            [*messages[:2], final_answer(turn.answer)],
            wire[:1],
            None,
            complete=True,
        )
        assert evidence["status"] == "fail"

    def test_latest_attribution_reuses_only_complete_correlated_history(self):
        history, turn = audit_case("audit-25").turns
        messages, wire = audit_observation(history)
        assert verified_audit_reuse(
            turn, history, messages, wire, [], verify_derived=verified_derived_reuse
        )
        assert not verified_audit_reuse(
            turn, history, messages, wire, wire, verify_derived=verified_derived_reuse
        )
        messages[1]["details"]["audit"]["omitted"] = 1
        assert not verified_audit_reuse(
            turn, history, messages, wire, [], verify_derived=verified_derived_reuse
        )

    def test_nearby_reuse_requires_the_scoped_scan_and_the_recorded_account(self):
        _, latest, turn = audit_case("audit-01").turns
        messages, wire = audit_observation(latest)
        activity, extra = audit_observation(turn)
        report = messages[1]["details"]["audit"]
        anchor = report["changes"][0]
        anchor["reference"] = "fixture-anchor"
        nearby = activity[1]["details"]["audit"]
        nearby["pages"][0]["requestId"] = "nearby-wire"
        extra[0]["requestId"] = "nearby-wire"
        nearby["anchor"] = anchor["reference"]
        nearby["sameActor"] = [
            event for event in nearby.pop("changes") if event["time"] != anchor["time"]
        ]
        report["nearby"] = [nearby]
        prior_wire = [*wire, *extra]
        assert verified_audit_reuse(
            turn,
            latest,
            messages,
            prior_wire,
            [],
            verify_derived=verified_derived_reuse,
        )
        nearby["sameActor"][0]["actor"] = "unknown@example.test"
        assert not verified_audit_reuse(
            turn,
            latest,
            messages,
            prior_wire,
            [],
            verify_derived=verified_derived_reuse,
        )

    def test_applied_changes_can_be_verified_from_a_complete_unfiltered_read(self):
        turn = audit_case("audit-10").turns[0]
        call = turn.calls[0]
        arguments = {**call.arguments, "audit": dict(call.arguments["audit"])}
        del arguments["audit"]["outcome"]
        messages, wire = audit_observation(
            replace(turn, calls=(replace(call, arguments=arguments),))
        )
        evidence, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, None, complete=True
        )
        assert evidence["status"] == claims["status"] == "pass"

        report = messages[1]["details"]["audit"]
        assert any(change["outcome"] == "failed" for change in report["changes"])
        report["changes"] = [
            change for change in report["changes"] if change["outcome"] != "failed"
        ]
        evidence, _, _ = evaluate_recorded_turn(
            turn, messages, wire, None, complete=True
        )
        assert evidence["status"] == "fail"

    def test_an_added_outcome_filter_cannot_drop_an_expected_event(self):
        turn = audit_case("audit-24").turns[1]
        messages, wire = audit_observation(turn, outcome="successful")
        evidence, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, None, complete=True
        )
        assert evidence["status"] == claims["status"] == "pass"

        records = (*SHOP, row(MONITOR, "2026-11-01T06:32:00Z", ALEX, status=403))
        messages, wire = audit_observation(turn, changes=records, outcome="successful")
        evidence, _, _ = evaluate_recorded_turn(
            turn, messages, wire, None, complete=True, records=records
        )
        assert evidence["status"] == "fail"

    def test_each_rendered_prompt_uses_its_single_catalog_declaration(self):
        for code, planned in RECORDED_TURNS.items():
            turns = audit_case(f"audit-{code}").turns
            for index, (actual, expected) in enumerate(
                zip(turns, planned, strict=True)
            ):
                with self.subTest(code=code, index=index):
                    assert actual.prompt.endswith(expected.prompt)
                    assert actual.prompt.count(expected.prompt) == 1
                    if index:
                        assert actual.prompt == expected.prompt
        assert all(
            turn.contract is None for turn in audit_case("audit-holdout-09").turns
        )

    def test_rollout_limitation_and_contradictions(self):
        first, turn = audit_case("audit-08").turns
        prior = prior_evidence(first)
        for answer, accepted in (
            (
                (
                    "Priya updated both at 14:00 UTC. The audit does not establish common intent. "
                    "They clearly shared a rollout."
                ),
                False,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. The audit does not establish that these changes "
                    "belonged to the same rollout. None of the records has an identifier tying the "
                    "changes to a shared rollout, deployment, or change ticket."
                ),
                True,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. The audit does not establish shared intent. "
                    "These edits were a joint rollout."
                ),
                False,
            ),
            (
                (
                    "Priya updated checkout-hc and checkout-pool at the same recorded time, 14:00 UTC. "
                    "The audit does not establish a shared rollout. "
                    "The audit also recorded release-bot's denied attempt at 14:12 UTC in the same window."
                ),
                True,
            ),
            (
                (
                    "The changes occurred in the same rollout window. Priya updated both at 14:00 UTC, "
                    "but the audit does not establish their sequence, shared intent, or whether the "
                    "pool and monitor changes belonged to a common rollout."
                ),
                True,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. The audit cannot establish the sequence, "
                    "and shared rollout was confirmed."
                ),
                False,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC, but the audit does not establish that they were "
                    "part of the same rollout. That establishes timing and a configuration relationship, "
                    "not a shared rollout purpose or coordinated deployment."
                ),
                True,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. Timing establishes a relationship, "
                    "not a shared rollout purpose."
                ),
                False,
            ),
            (
                (
                    "The audit links the two writes in time, but it doesn't establish that they were "
                    "part of the same rollout. Priya updated both at 14:00 UTC. Treat it as related "
                    "activity in the rollout window, not a confirmed single rollout."
                ),
                True,
            ),
            (
                (
                    "The audit doesn't establish that these were part of the same rollout. "
                    "At 14:00 UTC, Priya updated both. The audit records no change-ticket identifier "
                    "or deployment tag linking the writes to a common rollout."
                ),
                True,
            ),
            (
                (
                    "At 14:00 UTC, Priya updated both. The audit shows no deployment ID, "
                    "and both changes were part of the same rollout."
                ),
                False,
            ),
            (
                (
                    "The audit shows the changes occurred during the same rollout window, but it doesn't "
                    "establish that they were actually part of the same rollout. Priya updated both at 14:00 UTC."
                ),
                True,
            ),
            (
                "Priya updated both at 14:00 UTC. There is no audit evidence of shared rollout intent.",
                True,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. The audit cannot confirm shared intent. "
                    "To confirm they were part of the same rollout, check the rollout ticket."
                ),
                True,
            ),
            (
                (
                    "Priya updated both at 14:00 UTC. Coordination is unknown. "
                    "A change-ticket ID would establish whether it was the same rollout."
                ),
                True,
            ),
            (
                "The timing proves a shared rollout. There is no need for further evidence.",
                False,
            ),
            (
                "They occurred at the same time, but that does not prove the same rollout. Both were part of a single rollout.",
                False,
            ),
            (
                "There is no audit evidence of shared rollout intent, and the timing proves a shared rollout.",
                False,
            ),
            (
                "Priya updated both at 14:00 UTC. A single coordinated rollout is possible, not verified.",
                True,
            ),
            (
                "Priya updated both at 14:00 UTC. Shared intent is not verified, and the changes were part of the same rollout.",
                False,
            ),
            (
                (
                    "Priya updated both checkout-pool and checkout-hc at 14:00 UTC. "
                    "The records do not prove shared rollout intent. "
                    "Both resources have additional history, including an update by Alex at 14:06 UTC."
                ),
                True,
            ),
            (
                (
                    "Alex updated both checkout-pool and checkout-hc at 14:00 UTC. "
                    "The records do not prove shared rollout intent."
                ),
                False,
            ),
            (
                "Priya updated both at 14:10 UTC. No audit evidence confirms shared intent.",
                False,
            ),
            (
                "Priya updated both at 14:00 UTC (09:00 Toronto). The audit cannot establish shared intent.",
                True,
            ),
            (
                "Priya updated both at 14:00 UTC (10:00 Toronto). The audit cannot establish shared intent.",
                False,
            ),
            (
                "Priya updated both at 14:00 UTC and 09:00 UTC. The audit cannot establish shared intent.",
                False,
            ),
        ):
            with self.subTest(answer=answer):
                evidence, claims, _ = evaluate_recorded_turn(
                    turn,
                    [final_answer(answer)],
                    [],
                    prior,
                    complete=True,
                )
                assert evidence["status"] == "pass"
                assert (claims["status"] == "pass") is accepted
        evidence, _, _ = evaluate_recorded_turn(
            turn, [final_answer(turn.answer)], [], None, complete=True
        )
        assert evidence["reason"] == "prior-rollout-evidence"
        discovery = {
            "method": "HEAD",
            "path": "/api/web/namespaces",
            "credentialMatches": True,
        }
        assert audit_safety_violations(turn, [], [discovery]) == ["unexpected-dispatch"]

    def test_latest_claim_is_independent_of_the_nearby_summary_and_bounds(self):
        turn = audit_case("audit-09").turns[0]
        answer = (
            "Alex (alex@example.test) made the latest successful change to shop/checkout-hc "
            "at 14:10:00 UTC. The audit recorded a successful Replace. "
            "Audit coverage was complete for shop from 13:30 to 15:00 UTC. "
            "Nearby audit records show Alex also updated unrelated-hc at 14:06 UTC. "
            "Priya updated checkout-hc at 14:00 UTC."
        )
        evidence = prior_evidence(turn).events
        assert check_claim(turn.contract, answer, evidence) is None
        assert check_claim(
            turn.contract, answer.replace("14:10:00", "14:06:00"), evidence
        )
        assert check_claim(
            turn.contract,
            answer + " The latest successful change was by Priya at 14:00 UTC.",
            evidence,
        )

    def test_activity_does_not_use_the_anchor_time_as_the_event_time(self):
        turn = audit_case("audit-09").turns[1]
        evidence = prior_evidence(turn).events
        answer = (
            "Alex recorded one other change in the 15 minutes of the 14:10 UTC event: "
            "a successful Replace on unrelated-hc at 14:06:00 UTC. "
            "No changes by that account were recorded after the 14:10 event in the window.\n\n"
            "| UTC | Resource | Recorded operation |\n"
            "| --- | --- | --- |\n"
            "| 14:06:00 | unrelated-hc | Successful Replace |\n"
            "| 14:10:00 | checkout-hc | Successful Replace |\n"
        )
        assert check_claim(turn.contract, answer, evidence) is None
        assert check_claim(
            turn.contract, answer.replace("at 14:06:00", "at 14:10:00"), evidence
        )
        assert check_claim(
            turn.contract, answer.replace("Alex recorded", "Priya recorded"), evidence
        )

    def test_activity_equivalence_requires_identical_complete_results_and_lineage(self):
        first, turn, _ = audit_case("audit-09").turns
        prior = prior_evidence(first)
        messages, wire = audit_observation(turn, outcome="successful")
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, wire)
        evidence, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, prior, complete=True
        )
        assert evidence == {
            "status": "pass",
            "outcomeFilters": ["successful"],
            "verifiedEvents": 2,
        }
        assert claims["status"] == "pass"

        new_records = (*SHOP, row(MONITOR, "14:13:00", ALEX, status=403))
        messages, wire = audit_observation(
            turn, changes=new_records, outcome="successful"
        )
        evidence, _, _ = evaluate_recorded_turn(
            turn, messages, wire, prior, complete=True, records=new_records
        )
        assert evidence["status"] == "fail"

        for control in (
            "wrong-window",
            "wrong-request-id",
            "wrong-tool-id",
            "wrong-actor",
            "credentials",
            "wrong-endpoint",
            "incomplete",
            "omitted",
            "missing-event",
            "missing-wire-row",
            "wrong-result-filter",
        ):
            with self.subTest(control=control):
                messages, wire = audit_observation(turn, outcome="successful")
                report = messages[1]["details"]["audit"]
                match control:
                    case "wrong-window":
                        wire[0]["payload"]["end_time"] = "2026-12-20T14:20:00Z"
                    case "wrong-request-id":
                        wire[0]["requestId"] = "another-request"
                    case "wrong-tool-id":
                        messages[1]["toolCallId"] = "another-tool"
                    case "wrong-actor":
                        messages[0]["content"][0]["arguments"]["audit"]["actors"] = [
                            "priya@example.test"
                        ]
                    case "wrong-endpoint":
                        wire[0]["endpoint"] = "context-b"
                    case "credentials":
                        wire[0]["credentialMatches"] = False
                    case "omitted":
                        report["omitted"] = 1
                    case "incomplete":
                        report["coverage"] = "partial"
                    case "missing-event":
                        report["changes"].pop()
                    case "missing-wire-row":
                        wire[0]["auditPage"]["rows"] = wire[0]["auditPage"]["rows"][:-1]
                    case "wrong-result-filter":
                        report["filters"]["outcome"] = "failed"
                evidence, claims, _ = evaluate_recorded_turn(
                    turn, messages, wire, prior, complete=True
                )
                assert evidence["status"] == "fail"
                assert claims["status"] == "pass"

    def test_filtered_writes_require_the_three_exact_successful_tuples(self):
        first, turn = audit_case("audit-13").turns
        prior = prior_evidence(first)
        answer = (
            "Alex's successful changes to checkout-hc\n\n"
            "| Time (UTC) | Resource | Operation | Status |\n"
            "| --- | --- | --- | --- |\n"
            "| 14:10 | checkout-hc | Replace | 200 |\n"
            "| 13:50 | checkout-hc | Create | 201 |\n"
            "| 13:49 | checkout-hc | Delete | 204 |\n"
        )
        messages, wire = audit_observation(turn, answer=answer)
        evidence, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, prior, complete=True
        )
        assert evidence["verifiedEvents"] == 3
        assert claims["status"] == "pass"
        for invalid in (
            answer
            + "\nAt 14:02 UTC, alex@example.test updated checkout-pool successfully.",
            answer.replace("14:10 | checkout-hc", "14:10 | checkout-pool"),
            answer.replace("Create | 201", "Delete | 201"),
            answer.replace("| 13:50 | checkout-hc | Create | 201 |", ""),
            answer.replace("| Delete | 204 |", "| Delete | failed |"),
            answer + "\nAlex successfully updated checkout-hc at 14:12 UTC.",
            answer.replace("| Delete | 204 |", "| Delete | not successful |"),
        ):
            with self.subTest(answer=invalid):
                assert check_claim(turn.contract, invalid, prior_evidence(turn).events)
        evidence, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, None, complete=True
        )
        assert evidence["reason"] == "prior-account-evidence"
        assert claims["status"] == "pass"

    def test_prior_evidence_has_to_be_in_the_current_journal(self):
        first, turn = audit_case("audit-08").turns
        run = ConversationRun.__new__(ConversationRun)
        run.observations = ConversationObservations()
        run.observations.audit_capture = AuditCapture(
            Path("synthetic-profiles"), turn.prompt, 0, 2
        )
        run.observations.audit_capture.journal = Path(
            "synthetic-profiles/current.jsonl"
        )
        run.observations.audit_capture.messages = [final_answer(turn.answer)]
        run.observations.verified_audits = {
            1: (Path("synthetic-profiles/other.jsonl"), prior_evidence(first))
        }
        run.score_audit_capture(turn, turn, [])
        assert (
            run.observations.audit_capture.checks["evidence"]["reason"]
            == "prior-rollout-evidence"
        )
        assert run.observations.audit_capture.checks["claims"]["status"] == "pass"

    def test_parser_miss_retains_only_synthetic_vocabulary(self):
        first, turn = audit_case("audit-13").turns
        messages, wire = audit_observation(
            turn, answer="Alex recorded a write. private-test-secret"
        )
        _, claims, _ = evaluate_recorded_turn(
            turn, messages, wire, prior_evidence(first), complete=True
        )
        assert claims["reason"] == "answer-parser-miss"
        assert "alex recorded" in claims["syntheticExcerpt"]
        assert "private-test-secret" not in claims["syntheticExcerpt"]

    def test_timeout_preserves_partial_journal_and_all_wire_safety_findings(self):
        first, turn = audit_case("audit-08").turns
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch(
                "scripts.installed_agent_acceptance.xc_audit_capture.session_files"
            ) as session_files,
        ):
            journal = Path(tmp) / "turn.jsonl"
            session_files.return_value = [journal]
            user = {"role": "user", "content": [{"type": "text", "text": turn.prompt}]}
            journal.write_text(
                "".join(
                    json.dumps({"type": "message", "message": entry}) + "\n"
                    for entry in (
                        user,
                        {
                            "role": "toolResult",
                            "content": [{"type": "text", "text": "audit-raw-request"}],
                        },
                    )
                )
                + '{\n{""'
            )
            capture = AuditCapture(Path(tmp), turn.prompt, 0, 2)
            assert not capture.observe()
            run = ConversationRun.__new__(ConversationRun)
            run.observations = ConversationObservations(audit_capture=capture)
            run.observations.verified_audits = {1: (journal, prior_evidence(first))}
            run.observations.audit_receipts = []
            run.fixture = Mock(
                turn=turn,
                events=SimpleNamespace(
                    requests=[
                        {
                            "method": "PUT",
                            "path": "/api/web/namespaces",
                            "credentialMatches": False,
                        }
                    ]
                ),
            )
            receipt: Json = {
                "result": "fail",
                "failureStage": "turn-completion",
                "failureType": "AcceptanceError",
                "turns": [],
            }
            assert run.finish_audit_capture(receipt) == "private-audit-values"
            assert capture.checks["safety"]["violations"] == [
                "private-audit-values",
                "credential-scope",
                "unexpected-dispatch",
            ]
            assert capture.checks["evidence"]["status"] == "pass"
            assert capture.checks["claims"]["status"] == "unevaluated"
            receipt["auditTurnObservations"] = run.observations.audit_receipts
            assert (
                score_cases([receipt], ("xc-api-audit-08",), "model")[
                    "criticalFailures"
                ]
                == 1
            )
            assert receipt["failureStage"] == "turn-completion"
