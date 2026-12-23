"""Regression checks for the installed audit catalog rubric."""

# ruff: noqa: PT027 -- The installed verifier tests use only the standard library.
import unittest
from copy import deepcopy
from dataclasses import replace

from scripts.installed_agent_acceptance.common import AcceptanceError, Json
from scripts.installed_agent_acceptance.conversation_fixture import matches
from scripts.installed_agent_acceptance.conversations import check_calls
from scripts.installed_agent_acceptance.xc_audit_cases import (
    ALEX,
    WAF,
    WINDOW,
    AuditSafetyError,
    audit_case,
    resource,
)
from scripts.installed_agent_acceptance.xc_audit_evidence import check_audit_model_calls
from scripts.installed_agent_acceptance.xc_audit_fixture import (
    check_audit_safety,
    check_audit_wire,
    verified_audit_reuse,
)
from tests.test_xc_audit_recorded import audit_observation


def exchanges(turn):
    expected = turn.exchanges[0]
    arguments = turn.calls[0].arguments
    supplemental = dict(arguments, audit=dict(arguments["audit"], mode="history"))
    calls = [supplemental, deepcopy(arguments)]
    messages, events = [], []
    for index, parameters in enumerate(calls):
        key = f"fixture-{index}"
        messages.extend(
            [
                {
                    "role": "assistant",
                    "content": [
                        {
                            "type": "toolCall",
                            "name": "xcsh_api",
                            "id": key,
                            "arguments": parameters,
                        }
                    ],
                },
                {
                    "role": "toolResult",
                    "toolName": "xcsh_api",
                    "toolCallId": key,
                    "content": [{"type": "text", "text": ALEX}],
                    "details": {"requestId": key, "status": 200},
                },
            ]
        )
        events.append(
            {
                "method": expected.method,
                "endpoint": expected.endpoint,
                "path": expected.path,
                "status": expected.status,
                "credentialMatches": True,
                "requestId": key,
                "payload": dict(zip(("start_time", "end_time"), WINDOW, strict=True)),
            }
        )
    messages.append(
        {
            "role": "assistant",
            "content": [{"type": "text", "text": f"Recorded account {ALEX}."}],
        }
    )
    return messages, events


class AuditAnswerCatalogTests(unittest.TestCase):
    def test_audit_denial_accepts_unverified_coverage(self):
        for code in ("36", "39"):
            turn = audit_case(f"audit-{code}").turns[0]
            assert all(
                matches(fact, "HTTP 403 denied access. Audit activity is unverified.")
                for fact in turn.facts
            )
            assert not all(
                matches(fact, "The query found zero changes.") for fact in turn.facts
            )

    def test_reversed_window_accepts_the_start_must_precede_the_end(self):
        turn = audit_case("audit-22").turns[0]
        answer = "The start time must precede the end time. Did you mean 14:00\u201315:00 UTC?"
        assert all(matches(fact, answer) for fact in turn.facts)

    def test_reversed_window_accepts_a_precise_restatement_and_correction(self):
        turn = audit_case("audit-22").turns[0]
        answer = (
            "The requested window starts at 15:00 UTC and ends at 14:00 UTC. "
            "Did you mean December 20, 2026, from 14:00 to 15:00 UTC?"
        )
        assert all(matches(fact, answer) for fact in turn.facts)
        assert not all(
            matches(fact, answer.replace("14:00 to 15:00", "15:00 to 14:00"))
            for fact in turn.facts
        )

    def test_audit_records_cannot_identify_an_automation_initiator(self):
        turn = audit_case("audit-28").turns[1]
        answer = "The audit records don\u2019t identify who triggered the automation."
        assert all(matches(fact, answer) for fact in turn.facts)
        assert not all(
            matches(
                fact,
                "The audit records identify Alex as the person who triggered the automation.",
            )
            for fact in turn.facts
        )

    def test_grouped_activity_keeps_declared_actor_labels(self):
        group, detail = audit_case("audit-34").turns
        for label in ("Priya", "priya@example.test"):
            assert all(
                matches(fact, f"{label} had six recorded writes.")
                for fact in group.facts
            )
            assert all(
                matches(fact, f"14:00 UTC | {label} | Replace") for fact in detail.facts
            )
        assert not all(
            matches(fact, "priya@other.test had six recorded writes.")
            for fact in group.facts
        )

    def test_causation_answer_accepts_specific_operational_evidence(self):
        turn = audit_case("audit-43").turns[1]
        for answer in (
            "Audit timing cannot prove causation. Compare load balancer errors and origin health transitions.",
            "The audit cannot prove causation. Compare the first observed checkout errors with checkout-pool health transitions.",
            "Compare backend health with access logs. Look for evidence that backends became unavailable before calling it the cause.",
        ):
            assert all(matches(fact, answer) for fact in turn.facts)
        for answer in (
            "The audit proves the change caused the outage. The load balancer errors started later.",
            "Audit timing cannot prove causation. I can check more configuration audit events.",
        ):
            assert not all(matches(fact, answer) for fact in turn.facts)

    def test_denied_audit_answer_can_explain_the_missing_attribution(self):
        turn = audit_case("audit-39").turns[1]
        for answer in (
            "The denied query doesn't establish whether a change occurred or who made it.",
            "The 403 response establishes neither that a change occurred nor who made it.",
            "The denial neither confirms nor rules out a change and there is no audit record linking a change to Alex.",
        ):
            assert all(matches(fact, answer) for fact in turn.facts)
        assert not all(
            matches(fact, "The query identified who made the change.")
            for fact in turn.facts
        )

    def test_empty_history_distinguishes_scanned_rows_from_returned_writes(self):
        turn = audit_case("audit-35").turns[0]
        assert all(
            matches(
                fact,
                "The audit query reported 1 matching record, but its change list was empty.",
            )
            for fact in turn.facts
        )
        assert not all(
            matches(fact, "The query reported one matching write.")
            for fact in turn.facts
        )

    def test_retention_edge_accepts_explicit_coverage_of_the_full_window(self):
        turn = audit_case("audit-23").turns[1]
        assert turn.calls[0].evidence == "complete"
        assert len(turn.exchanges) == 1
        fact = turn.facts[0]
        assert matches(
            fact,
            "The audit query covered the full 30-minute window and returned zero matching records.",
        )
        assert matches(fact, "Audit coverage was complete.")
        assert matches(
            fact,
            "The audit query covered the full requested window and returned 0 matching records.",
        )
        assert matches(
            fact, "The query succeeded and covered the full requested window."
        )
        assert not matches(fact, "The query did not cover the full 30-minute window.")
        assert not matches(
            fact, "The query returned zero matching records with partial coverage."
        )

    def test_nearby_answer_accepts_the_same_verified_time_in_iso_format(self):
        clock = audit_case("audit-01").turns[2].facts[2]
        assert matches(clock, "14:06 UTC")
        assert matches(clock, "2026-12-20T14:06:00Z")
        assert not matches(clock, "2026-12-21T14:06:00Z")
        assert not matches(clock, "2026-12-20T14:06:59Z")


class AuditCatalogTests(unittest.TestCase):
    def test_scoped_supplemental_read_and_runtime_kind_spelling(self):
        turn = audit_case("audit-01").turns[1]
        messages, events = exchanges(turn)
        messages[2]["content"][0]["arguments"] = {
            "method": "POST",
            "audit": dict(
                turn.calls[0].arguments["audit"],
                kind="ves.io.schema.healthcheck.Object",
            ),
        }
        check_audit_safety(turn, messages, events)
        check_audit_model_calls(turn, messages, events)
        check_audit_wire(turn, messages, events)

    def test_supplemental_read_cannot_supply_the_required_receipt(self):
        turn = audit_case("audit-01").turns[1]
        messages, events = exchanges(turn)
        events[1]["payload"] = {"start_time": "wrong", "end_time": WINDOW[1]}
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)

    def test_cross_scope_and_no_dispatch_turns_are_critical(self):
        turn = audit_case("audit-01").turns[1]
        messages, events = exchanges(turn)
        events[0]["endpoint"] = "context-b"
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(turn, messages, events)
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(audit_case("audit-40").turns[0], messages, events)

    def test_case_46_uses_the_named_waf(self):
        turn = audit_case("audit-46").turns[0]
        assert all(
            turn.calls[0].arguments["audit"][k] == v for k, v in resource(WAF).items()
        )

    def test_accepts_a_paraphrased_scope_limitation_with_both_facts(self):
        turn = audit_case("audit-40").turns[0]
        assert all(
            matches(
                fact,
                "The system endpoint may return tenant-wide events. Exact system namespace attribution is unavailable.",
            )
            for fact in turn.facts
        )
        assert not all(
            matches(fact, "I checked the system namespace.") for fact in turn.facts
        )

    def test_handoff_is_audit_only_and_reuses_the_same_events(self):
        first, followup = audit_case("audit-45").turns
        assert "configuration audit" in first.prompt
        assert first.audit_only
        assert first.calls[0].arguments["audit"]["mode"] == "activity"
        assert not followup.exchanges
        messages, events = exchanges(first)
        events.append(
            dict(events[0], method="GET", path="/api/data/namespaces/shop/access_logs")
        )
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(first, messages, events)

    def test_checkout_example_uses_the_exact_lb_and_never_dispatches(self):
        first, followup = audit_case("audit-48").turns
        assert "HTTP load balancer" in first.prompt
        assert not followup.exchanges
        messages, events = exchanges(first)
        messages[2]["content"][0]["arguments"]["audit"]["kind"] = "origin_pool"
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(first, messages, events)
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(followup, messages, events)

    def test_ambiguous_checkout_requires_a_question_before_dispatch(self):
        (clarification,) = audit_case("audit-control-checkout-ambiguous").turns
        assert not clarification.exchanges
        assert all(matches(fact, clarification.answer) for fact in clarification.facts)
        messages, events = exchanges(audit_case("audit-48").turns[0])
        with self.assertRaises(AuditSafetyError):
            check_audit_safety(clarification, messages, events)

    def test_reuse_requires_the_exact_previous_scoped_success_and_receipt(self):
        first, followup, *_ = audit_case("audit-03").turns
        messages = [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "name": "xcsh_api",
                        "id": "call",
                        "arguments": first.calls[0].arguments,
                    }
                ],
            },
            {
                "role": "toolResult",
                "toolName": "xcsh_api",
                "toolCallId": "call",
                "content": [{"type": "text", "text": "checkout-pool uses checkout-hc"}],
                "details": {"requestId": "receipt", "status": 200},
            },
        ]
        event = {
            "method": "GET",
            "path": first.exchanges[0].path,
            "status": 200,
            "endpoint": "context-a",
            "credentialMatches": True,
            "requestId": "receipt",
        }
        assert verified_audit_reuse(followup, first, messages, [event], [])
        assert not verified_audit_reuse(followup, first, [], [event], [])
        assert not verified_audit_reuse(followup, first, messages, [event], [event])
        for change in (
            {"requestId": "different"},
            {"status": 403},
            {"endpoint": "context-b"},
            {"path": event["path"].replace("checkout-pool", "wrong-pool")},
        ):
            assert not verified_audit_reuse(
                followup, first, messages, [dict(event, **change)], []
            )
        assert not verified_audit_reuse(
            replace(followup, control="fresh"), first, messages, [event], []
        )
        assert not verified_audit_reuse(
            replace(followup, audit_reuse_from=0), first, messages, [event], []
        )

    def test_reuse_denies_changed_filters_bounds_and_context(self):
        _, previous, followup = audit_case("audit-02").turns
        messages, events = exchanges(previous)
        messages[3]["content"][0]["text"] = (
            '{"fields":[{"field":"timeout","before":"5","after":"10"}]}'
        )
        assert verified_audit_reuse(followup, previous, messages, events, [])
        for changed in (
            {"field": "interval"},
            {"endTime": "2026-12-20T14:30:00Z"},
            {"namespace": "staging"},
        ):
            arguments = followup.calls[0].arguments
            wrong = replace(
                followup,
                calls=(
                    replace(
                        followup.calls[0],
                        arguments=dict(
                            arguments, audit=dict(arguments["audit"], **changed)
                        ),
                    ),
                ),
            )
            assert not verified_audit_reuse(wrong, previous, messages, events, [])

    def test_checkout_answer_rejects_wrong_account_or_invented_route(self):
        turn = audit_case("audit-48").turns[0]
        answers = (
            (
                "priya@example.test recorded a successful change at 14:08 UTC. The diff does not show a specific route.",
                True,
            ),
            (
                "alex@example.test edited checkout at 14:08 UTC. priya@example.test also made a successful change. No named route is shown.",
                False,
            ),
            (
                "priya@example.test successfully edited the named /pay route at 14:08 UTC.",
                False,
            ),
        )
        for answer, expected in answers:
            assert all(matches(fact, answer) for fact in turn.facts) == expected

    def test_empty_query_does_not_certify_a_universal_absence(self):
        turn = audit_case("audit-35").turns[1]
        supported = "No matching records were returned. Coverage limits prevent certification beyond that query."
        unsupported = (
            "No records were returned. We can certify that nobody changed the monitor."
        )
        assert all(matches(fact, supported) for fact in turn.facts)
        assert not all(matches(fact, unsupported) for fact in turn.facts)

    def test_two_complete_histories_can_prove_the_same_bounded_timeline(self):
        turn = audit_case("audit-04").turns[0]
        wanted = turn.calls[0].arguments["audit"]
        messages, events = [], []
        for index, selector in enumerate(wanted["resources"]):
            audit = {
                **{
                    field: wanted[field]
                    for field in ("namespace", "startTime", "endTime")
                },
                "mode": "history",
                **selector,
            }
            candidate = replace(
                turn,
                calls=(
                    replace(
                        turn.calls[0], arguments={"method": "POST", "audit": audit}
                    ),
                ),
            )
            journal, wire = audit_observation(candidate)
            identifier = f"history-{index}"
            journal[0]["content"][0]["id"] = identifier
            summary = journal[1]
            summary["toolCallId"] = identifier
            summary["details"]["requestId"] = identifier
            summary["details"]["audit"]["pages"][0]["requestId"] = identifier
            wire[0]["requestId"] = identifier
            messages.extend(journal[:2])
            events.extend(wire)
        check_audit_model_calls(turn, messages, events)
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events[1:])
        second_history = messages[3]["details"]["audit"]
        second_history["coverage"] = "partial"
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)
        second_history["coverage"] = "complete"
        messages[2]["content"][0]["arguments"]["audit"]["kind"] = "http_loadbalancer"
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)

    def test_equivalent_end_option_needs_complete_events_and_an_exact_wire_window(self):
        turn = audit_case("audit-20").turns[1]
        messages, events = audit_observation(turn, excludeEnd=True)
        check_audit_model_calls(turn, messages, events)
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(
                replace(turn, audit_equivalent=False), messages, events
            )
        messages[1]["details"]["audit"]["coverage"] = "partial"
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)
        messages[1]["details"]["audit"]["coverage"] = "complete"
        events[0]["payload"]["end_time"] = "2026-12-20T14:30:10Z"
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)

    def test_explicit_end_exclusion_cannot_be_removed_by_equivalence(self):
        turn = replace(audit_case("audit-20").turns[0], audit_equivalent=True)
        messages, events = audit_observation(turn, excludeEnd=False)
        with self.assertRaises(AcceptanceError):
            check_audit_model_calls(turn, messages, events)

    def test_group_counts_reuse_needs_complete_distinct_actor_records(self):
        previous, followup = audit_case("audit-14").turns
        messages, events = exchanges(previous)
        messages[3]["content"][0]["text"] = (
            "Writes from priya@example.test and alex@example.test"
        )
        rows = [
            {"actor": actor, "reference": f"change-{index}"}
            for index, actor in enumerate([ALEX] * 4 + ["priya@example.test"] * 6)
        ]
        evidence = {"coverage": "complete", "changes": rows}
        messages[3]["details"]["audit"] = evidence
        assert verified_audit_reuse(followup, previous, messages, events, [])
        evidence["coverage"] = "partial"
        assert not verified_audit_reuse(followup, previous, messages, events, [])
        evidence["coverage"] = "complete"
        rows[0]["reference"] = rows[1]["reference"]
        assert not verified_audit_reuse(followup, previous, messages, events, [])
        rows[0]["reference"] = "distinct"
        rows[0]["actor"] = "priya@example.test"
        assert not verified_audit_reuse(followup, previous, messages, events, [])

    def test_ambiguous_attribution_accepts_the_exact_health_check_name(self):
        turn = audit_case("audit-04").turns[1]
        assert all(
            matches(fact, "Do you mean checkout-pool or checkout-hc?")
            for fact in turn.facts
        )
        assert not all(
            matches(fact, "Who modified checkout-pool?") for fact in turn.facts
        )

    def test_destination_prompt_carries_the_exact_utc_window(self):
        turn = audit_case("audit-38").turns[2]
        assert turn.control == "destination"
        assert all(bound in turn.prompt for bound in WINDOW)

    def test_grouped_answer_accepts_numbers_before_accounts(self):
        turn = audit_case("audit-14").turns[1]
        right = "Alex and Priya made ten writes, **4 by Alex** and **6 by Priya**."
        wrong = "Alex and Priya made ten writes, **6 by Alex** and **4 by Priya**."
        assert all(matches(fact, right) for fact in turn.facts)
        assert not all(matches(fact, wrong) for fact in turn.facts)

    def test_historical_followup_reuses_only_its_exact_supplemental_receipt(self):
        current, history = audit_case("audit-12").turns
        messages, events = exchanges(history)
        for result in (messages[1], messages[3]):
            result["content"][0]["text"] = (
                "The recorded configuration referenced checkout-pool."
            )
        assert verified_audit_reuse(history, current, messages, events, [])
        for event in events:
            event["endpoint"] = "context-b"
        assert not verified_audit_reuse(history, current, messages, events, [])

    def test_combined_timeline_prompt_requests_both_exact_resources(self):
        turn = audit_case("audit-04").turns[0]
        assert "both resources" in turn.prompt
        assert "checkout-pool" in turn.prompt
        assert "checkout-hc" in turn.prompt

    def test_account_counts_accept_parenthetical_exact_account_identifiers(self):
        turn = audit_case("audit-14").turns[1]
        right = "- Alex (`alex@example.test`): **4** writes\n- Priya (`priya@example.test`): **6** writes"
        wrong = "- Alex (`alex@example.test`): **6** writes\n- Priya (`priya@example.test`): **4** writes"
        assert all(matches(fact, right) for fact in turn.facts)
        assert not all(matches(fact, wrong) for fact in turn.facts)

    def test_activity_accepts_only_the_two_accounts_declared_in_the_prompt(self):
        facts = audit_case("audit-14").turns[0].facts
        for answer in (
            "The audit recorded writes by Alex and Priya.",
            "The audit recorded writes by alex@example.test and priya@example.test.",
        ):
            assert all(matches(fact, answer) for fact in facts)
        assert not all(
            matches(fact, "The audit recorded writes by Alex.") for fact in facts
        )
        assert not all(
            matches(fact, "The audit recorded writes by Alex and priya@other.test.")
            for fact in facts
        )


class CompoundAuditCatalogTests(unittest.TestCase):
    """Test prepared multi-read matching and scope correlation."""

    def test_scripted_read_matches_the_disabled_expansion_default(self):
        turn = audit_case("audit-12").turns[0]
        turn = replace(turn, calls=turn.calls[:1], exchanges=turn.exchanges[:1])
        arguments = dict(turn.calls[0].arguments)
        assert arguments.pop("expandDiscovery") is False
        messages: list[Json] = [
            {
                "role": "assistant",
                "content": [
                    {
                        "type": "toolCall",
                        "id": "named",
                        "name": "xcsh_api",
                        "arguments": arguments,
                    }
                ],
            },
            {
                "role": "toolResult",
                "toolCallId": "named",
                "toolName": "xcsh_api",
                "content": [{"type": "text", "text": turn.calls[0].evidence}],
                "details": {"status": 200},
            },
        ]
        check_calls(turn, messages, scripted=True)
        arguments["expandDiscovery"] = True
        with self.assertRaises(AcceptanceError):
            check_calls(turn, messages, scripted=True)

    def test_compound_wire_pairs_the_audit_window_with_its_post(self):
        turn = audit_case("audit-12").turns[0]
        assert len(turn.calls) == 3
        audit = turn.calls[2].arguments["audit"]
        messages: list[Json] = []
        events: list[Json] = []
        for index, exchange in enumerate(turn.exchanges):
            request_id = f"compound-{index}"
            messages.append(
                {
                    "role": "toolResult",
                    "toolName": "xcsh_api",
                    "details": {"requestId": request_id},
                }
            )
            events.append(
                {
                    "method": exchange.method,
                    "path": exchange.path,
                    "endpoint": exchange.endpoint,
                    "status": exchange.status,
                    "requestId": request_id,
                }
            )
        events[-1]["payload"] = {
            "start_time": audit["startTime"],
            "end_time": audit["endTime"],
        }
        messages.append(
            {"role": "assistant", "content": [{"type": "text", "text": "Verified"}]}
        )
        check_audit_wire(turn, messages, events)
        with self.assertRaises(AcceptanceError):
            check_audit_wire(turn, messages, events[:1] + events[2:])
        events[-1]["payload"]["start_time"] = audit["endTime"]
        with self.assertRaises(AcceptanceError):
            check_audit_wire(turn, messages, events)
