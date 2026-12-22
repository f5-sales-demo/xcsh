"""Tests for audit evidence in installed live acceptance."""

import unittest

from scripts.installed_agent_acceptance.xc_api_live import (
    audit_actor_verified,
    card_has_evidence,
)
from scripts.installed_agent_acceptance.xc_api_live_lab import AuditActor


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
