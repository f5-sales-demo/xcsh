"""Tests for audit evidence in installed live acceptance."""

import unittest
from copy import deepcopy

from scripts.installed_agent_acceptance.xc_api_live import (
    audit_actor_verified,
    audit_records_verified,
    card_has_evidence,
    compound_audit_verified,
)
from scripts.installed_agent_acceptance.xc_api_live_lab import (
    AuditActor,
    AuditRecordCounts,
    CompoundAudit,
)


class AuditActorAcceptanceTest(unittest.TestCase):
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
    def test_requires_all_filters_on_the_same_scan_with_exact_matches(self):
        expected = CompoundAudit(
            "shop",
            "operator@example.test",
            "healthcheck",
            "monitor",
            "2026-12-20T14:00:00Z",
            "2026-12-20T14:30:00Z",
            frozenset({"first", "second"}),
        )
        wire = [{"requestId": "observed", "status": 200}]
        audit = {
            "mode": "activity",
            "namespace": expected.namespace,
            "startTime": expected.start,
            "endTime": expected.end,
            "coverage": "complete",
            "filters": {
                "actors": [expected.actor],
                "resources": [{"kind": expected.kind, "name": expected.name}],
                "outcome": "successful",
                "excludeEnd": True,
            },
            "pages": wire,
            "changes": [{"reference": event} for event in expected.events],
        }

        def verify(value):
            return compound_audit_verified(
                expected, wire, [{"details": {"audit": value}}]
            )

        assert verify(audit)
        for key in audit["filters"]:
            weakened = deepcopy(audit)
            weakened["filters"].pop(key)
            assert not verify(weakened)
        for key, wrong in {
            "mode": "history",
            "startTime": "2026-12-20T13:00:00Z",
            "coverage": "partial",
            "pages": [{"requestId": "unrelated", "status": 200}],
            "changes": [{"reference": "first"}],
        }.items():
            assert not verify({**audit, key: wrong})

    def test_record_group_evidence_must_match_the_correlated_response(self):
        expected = AuditRecordCounts(4, {"operator@example.test": 3}, "partial")
        group = {"field_aggregation": {"field": "USER", "topk": 100}}
        wire = [{"requestId": "observed", "body": {"aggs": {"users": group}}}]
        result = {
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
        assert audit_records_verified(expected, wire, [result])
        assert not audit_records_verified(expected, [*wire, *wire], [result])
        assert not audit_records_verified(
            expected, [{**wire[0], "requestId": "unrelated"}], [result]
        )
        result["details"]["auditAggregation"]["aggs"]["users"]["coverage"] = "complete"
        assert not audit_records_verified(expected, wire, [result])
