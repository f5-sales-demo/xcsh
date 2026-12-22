"""Verify before and after totals against independent observations."""

import importlib
import sys
import unittest


@unittest.skipUnless(sys.version_info >= (3, 11), "live driver requires Python 3.11")
class TrafficSplitFactsTests(unittest.TestCase):
    """Exercise live grading without model or API requests."""

    def test_total_row_is_bound_to_its_header(self) -> None:
        """Accept exact totals and preserve their association with each period."""
        lab = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_api_live_lab"
        )
        turn = lab.Turn((r"before[^\n]*23", r"after[^\n]*91"), traffic_totals=(23, 91))
        examples = (
            (
                "| Code | Before | After |\n| --- | ---: | ---: |\n| **Total** | **23** | 91 |",
                2,
            ),
            (
                "| Code | Second half | First half |\n| --- | --- | --- |\n| Total requests | 91 | 23 |",
                2,
            ),
            ("| Code | Before | After |\n| --- | --- | --- |\n| Total | 91 | 23 |", 0),
            (
                "| Code | Before | After |\n| --- | --- | --- |\n| HTTP 200 | 23 | 91 |",
                0,
            ),
            (
                "| Label | Requests | Delta |\n| --- | --- | --- |\n| Total | 23 | 91 |",
                0,
            ),
            ("Before: 23 requests. After: 91 requests.", 2),
        )
        for answer, expected in examples:
            with self.subTest(answer=answer):
                assert lab.answer_fact_count(turn, answer) == expected

    def test_prose_label_does_not_bind_a_number_across_a_table(self) -> None:
        """Keep excluded response breakdowns from joining unrelated prose."""
        lab = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_api_live_lab"
        )
        turn = lab.Turn((r"before[\s\S]{0,50}23",), traffic_totals=(23, 91))
        answer = "Before:\n| Code | Count |\n| --- | --- |\n| 200 | 4 |\n23 is the run number."
        assert lab.answer_fact_count(turn, answer) == 0
