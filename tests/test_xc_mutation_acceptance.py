"""Tests for the strict installed XC mutation sequence."""

import unittest

from scripts.installed_agent_acceptance.xc_api_cases import catalog_case


class MutationAcceptanceTest(unittest.TestCase):
    """Check model and transport expectations independently."""

    def test_natural_mutations_pin_model_and_transport_counts_separately(self):
        turns = catalog_case("mutation-one-call", "fixture").turns
        assert [turn.calls[0].arguments["method"] for turn in turns] == [
            "POST",
            "POST",
            "PUT",
            "GET",
            "DELETE",
            "DELETE",
        ]
        assert [turn.strict_mutation for turn in turns] == [
            True,
            True,
            True,
            False,
            True,
            True,
        ]
        assert [(item.method, item.status) for item in turns[-2].exchanges] == [
            ("GET", 200),
            ("DELETE", 200),
            ("GET", 404),
        ]
        assert [(item.method, item.status) for item in turns[-1].exchanges] == [
            ("GET", 404)
        ]
