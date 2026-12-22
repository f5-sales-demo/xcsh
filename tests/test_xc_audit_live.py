"""Tests for audit evidence in installed live acceptance."""

import unittest
from copy import deepcopy

from scripts.installed_agent_acceptance.common import Json
from scripts.installed_agent_acceptance.xc_api_live import (
    audit_actor_verified,
    audit_records_verified,
    compound_audit_verified,
)
from scripts.installed_agent_acceptance.xc_api_live_lab import (
    AuditActor,
    AuditRecordCounts,
    Expected,
    card_has_evidence,
    expanded_card_has_evidence,
)
from scripts.installed_agent_acceptance.xc_audit_live import compound_evidence
from scripts.installed_agent_acceptance.xc_audit_live_proof import (
    rendered_audit_buckets,
)


class AuditActorAcceptanceTest(unittest.TestCase):
    def test_certificate_card_requires_the_observed_fields_and_request_receipt(self):
        certificate = {"observations": [{"field": "provisioning_state"}]}
        body = "Automatic certificate • Next check in the same XC context • provisioning_state"
        options = {
            "required": "fixture-request",
            "audit": False,
            "certificate": certificate,
            "write": False,
        }
        assert expanded_card_has_evidence(body + " • fixture-request", **options)
        assert not expanded_card_has_evidence(body, **options)
        assert not expanded_card_has_evidence(
            body.replace("provisioning_state", "unrelated") + " • fixture-request",
            **options,
        )

    def test_uses_only_the_account_label_bound_to_the_independent_event(self):
        expected = AuditActor.from_row(
            {"user": "operator@example.test", "time": "2026-12-20T14:00:00Z"}
        )
        change = {
            "actor": "#AB12#",
            "reference": expected.reference,
            "outcome": "successful",
        }
        result = {"details": {"audit": {"changes": [change]}}}
        assert audit_actor_verified(expected, "Recorded account #AB12#.", [result])
        assert audit_actor_verified(
            expected, "Recorded account operator@example.test.", [result]
        )
        assert not audit_actor_verified(expected, "Recorded account #XX99#.", [result])
        change["reference"] = "0000000000000000"
        assert not audit_actor_verified(expected, "Recorded account #AB12#.", [result])

    def test_wrapped_card_preserves_the_exact_request_id(self):
        request = "00000000-0000-4000-8000-000000000001"
        assert card_has_evidence(
            "│ Request ID: 00000000-0000-4000-│\n│ 8000-000000000001 │", request
        )
        assert not card_has_evidence(
            "│ Request ID: 00000000-0000-4000-│\n│ 8000-000000000002 │", request
        )

    def test_requires_related_account_evidence_in_the_nearby_result(self):
        expected = AuditActor.from_row({"user": "other@example.test"}, "otherActors")
        change = {
            "actor": "#CD34#",
            "reference": expected.reference,
            "outcome": "successful",
        }
        result = {
            "details": {
                "audit": {"changes": [change], "nearby": [{"sameActor": [change]}]}
            }
        }
        assert not audit_actor_verified(expected, "Recorded account #CD34#.", [result])
        result["details"]["audit"]["nearby"] = [{"otherActors": [change]}]
        assert audit_actor_verified(expected, "Recorded account #CD34#.", [result])
        change["outcome"] = "failed"
        assert not audit_actor_verified(expected, "Recorded account #CD34#.", [result])


class CompoundAuditAcceptanceTest(unittest.TestCase):
    def test_requires_the_exact_call_and_each_scoped_page_for_all_events(self):
        path = "/api/data/namespaces/shop/audit_logs"
        start, end = "2026-12-20T14:00:00Z", "2026-12-20T14:30:00Z"
        bounds = {"start_time": start, "end_time": end, "query": "{}"}
        row = {
            "object_namespace": "shop",
            "object_name": "monitor",
            "object_type": "ves.io.schema.healthcheck.Object",
            "user": "operator@example.test",
            "time": "2026-12-20T14:05:00Z",
            "rpc": "ves.io.schema.healthcheck.API.Replace",
            "rsp_code": 200,
        }
        rows = [
            row,
            {**row, "time": "2026-12-20T14:15:00Z", "rsp_code": 204},
            {**row, "user": "different@example.test"},
            {**row, "object_name": "other"},
            {**row, "rsp_code": 403},
            {**row, "time": end},
        ]
        expected = compound_evidence(
            "shop", row, rows, Expected("POST", path, 200, bounds)
        )
        assert len(expected.events) == 2
        filters: Json = {
            "actors": [expected.actor],
            "resources": [{"kind": expected.kind, "name": expected.name}],
            "outcome": "successful",
            "excludeEnd": True,
        }
        wire: list[Json] = [
            {
                "requestId": "initial",
                "path": path,
                "method": "POST",
                "status": 200,
                "body": {**bounds, "namespace": "shop"},
                "cursor": "continuation",
            },
            {
                "requestId": "next",
                "path": f"{path}/scroll",
                "method": "POST",
                "status": 200,
                "body": {"namespace": "shop", "scroll_id": "continuation"},
            },
        ]
        scope = {
            "mode": "activity",
            "namespace": "shop",
            "startTime": start,
            "endTime": end,
        }
        call: Json = {
            "id": "call",
            "arguments": {"method": "POST", "audit": {**scope, **filters}},
        }
        audit: Json = {
            **scope,
            "coverage": "complete",
            "filters": {**filters, "actors": ["#AB12#"]},
            "scanned": len(rows),
            "matching": str(len(rows)),
            "pages": [
                {key: entry[key] for key in ("path", "requestId", "status")}
                for entry in wire
            ],
            "changes": [
                {
                    "reference": reference,
                    "time": time,
                    "operation": op,
                    "status": status,
                    "resource": filters["resources"][0],
                    "actor": "#AB12#",
                    "outcome": "successful",
                }
                for reference, time, op, status in expected.events
            ],
        }

        def verify(value, *, calls=None, dispatch=None, result_id="call"):
            result = {
                "toolCallId": result_id,
                "details": {"requestId": "initial", "audit": value},
            }
            return compound_audit_verified(
                expected,
                [call] if calls is None else calls,
                wire if dispatch is None else dispatch,
                [result],
            )

        assert verify(audit)
        self.check_masked_call(verify, call, audit)
        for key in filters:
            altered = deepcopy(call)
            altered["arguments"]["audit"].pop(key)
            assert not verify(audit, calls=[altered])
            invalid_result = deepcopy(audit)
            invalid_result["filters"].pop(key)
            assert not verify(invalid_result)
        assert not verify(audit, result_id="unrelated")
        assert not verify(audit, dispatch=[*wire, wire[0]])
        wrong_receipt = deepcopy(wire)
        wrong_receipt[1]["body"]["scroll_id"] = "unrelated"
        assert not verify(audit, dispatch=wrong_receipt)
        for key, wrong in {
            "mode": "history",
            "endTime": "2026-12-20T13:00:00Z",
            "coverage": "partial",
            "matching": "2",
            "pages": audit["pages"][:1],
            "changes": audit["changes"][:1],
        }.items():
            assert not verify({**audit, key: wrong})
        bad_timestamp = deepcopy(audit)
        bad_timestamp["changes"][0]["time"] = "2026-12-20T14:08:00Z"
        assert not verify(bad_timestamp)

    @staticmethod
    def check_masked_call(verify, call, audit):
        masked_call = deepcopy(call)
        masked_call["arguments"]["audit"]["actors"] = ["#AB12#"]
        assert verify(audit, calls=[masked_call])
        mismatched_call = deepcopy(masked_call)
        mismatched_call["arguments"]["audit"]["actors"] = ["#CD34#"]
        assert not verify(audit, calls=[mismatched_call])
        wrong_masked_event = deepcopy(audit)
        wrong_masked_event["changes"][0]["reference"] = "another-actor-event"
        assert not verify(wrong_masked_event, calls=[masked_call])

    def test_record_group_evidence_must_match_the_correlated_response(self):
        expected = AuditRecordCounts(4, {"operator@example.test": 3}, "partial")
        group = {"field_aggregation": {"field": "USER", "topk": 100}}
        wire = [{"requestId": "observed", "body": {"aggs": {"users": group}}}]
        result: Json = {
            "details": {
                "requestId": "observed",
                "auditAggregation": {
                    "total_hits": "4",
                    "aggs": {
                        "users": {
                            "buckets": [{"key": "operator@example.test", "count": "3"}],
                            "coverage": "partial",
                        }
                    },
                },
            }
        }
        answer = "4 records. Partial coverage. operator@example.test: 3."
        assert audit_records_verified(expected, wire, [result], answer, answer)
        assert not audit_records_verified(
            expected, [*wire, *wire], [result], answer, answer
        )
        assert not audit_records_verified(
            expected, [{**wire[0], "requestId": "unrelated"}], [result], answer, answer
        )
        group = result["details"]["auditAggregation"]["aggs"]["users"]
        group["buckets"].append(group["buckets"][0])
        assert not audit_records_verified(expected, wire, [result], answer, answer)
        group["buckets"].pop()
        result["details"]["auditAggregation"]["aggs"]["users"]["coverage"] = "complete"
        assert not audit_records_verified(expected, wire, [result], answer, answer)

    def test_masked_bucket_labels_must_resolve_in_the_settled_answer(self):
        expected = {"first.last@example.test": 3, "worker@example.test": 1}
        buckets = {"#AA11#": 3, "#BB22#": 1}
        journal = "**4 records**, complete.\n#AA11#: 3, #BB22#: 1."
        displayed = (
            "4 records, complete.\nfirst.last@example.test: 3, worker@example.test: 1."
        )
        assert rendered_audit_buckets(expected, buckets, journal, displayed)
        assert not rendered_audit_buckets(expected, buckets, journal, journal)
        assert not rendered_audit_buckets(
            expected, buckets, journal, displayed.replace("first.last", "first-last")
        )
        assert not rendered_audit_buckets(
            expected,
            buckets,
            journal,
            displayed.replace("first.last", "imposter.first.last"),
        )
        assert not rendered_audit_buckets(
            expected, {"#AA11#": 1, "#BB22#": 3}, journal, displayed
        )
        assert not rendered_audit_buckets(
            expected,
            buckets,
            journal,
            displayed.replace("worker@example.test", "first.last@example.test"),
        )

    def test_distinct_labels_with_equal_counts_require_distinct_displayed_users(self):
        expected = {"first@example.test": 2, "second@example.test": 2}
        buckets = {"#AA11#": 2, "#BB22#": 2}
        journal = "#AA11#: 2; #BB22#: 2."
        assert rendered_audit_buckets(
            expected, buckets, journal, "second@example.test: 2; first@example.test: 2."
        )
        assert not rendered_audit_buckets(
            expected,
            buckets,
            journal,
            "second@example.test: 2; second@example.test: 2.",
        )
