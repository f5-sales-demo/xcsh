"""Verify independent wire evidence for compound XC turns."""

# The installed acceptance suite runs with the Python standard library.
# ruff: noqa: PT027

import importlib
import sys
import unittest


@unittest.skipUnless(sys.version_info >= (3, 11), "live driver requires Python 3.11")
class CompoundRequestsTests(unittest.TestCase):
    """Keep an observed request bound to one fresh step."""

    def setUp(self) -> None:
        """Build two scoped responses and their corresponding journal results."""
        self.live = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_api_live"
        )
        self.lab = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_api_live_lab"
        )
        self.pool = "/api/config/namespaces/demo/origin_pools/pool"
        self.check = "/api/config/namespaces/demo/healthchecks/check"
        self.reads = [
            {"method": "GET", "path": self.pool, "status": 200, "requestId": "pool-1"},
            {
                "method": "GET",
                "path": self.check,
                "status": 200,
                "requestId": "check-1",
            },
        ]
        self.results = [{"details": request.copy()} for request in self.reads]
        self.turn = self.lab.Turn(
            (),
            (
                self.lab.Expected("GET", self.pool, 200),
                self.lab.Expected("GET", self.check, 200),
            ),
            exact_requests=True,
        )

    def test_requires_two_ordered_distinct_fresh_reads(self) -> None:
        """Check the compound flow and reject missing, extra, duplicate and stale wire rows."""
        self.live.check_requests(self.turn, "", self.reads, [], self.results)
        for actual, earlier in (
            (self.reads[:1], []),
            ([*self.reads, self.reads[0]], []),
            (self.reads[::-1], []),
            ([self.reads[0], {**self.reads[1], "requestId": "pool-1"}], []),
            (self.reads, self.reads[:1]),
        ):
            with (
                self.subTest(actual=actual, earlier=earlier),
                self.assertRaises(self.live.AcceptanceError),
            ):
                self.live.check_requests(self.turn, "", actual, earlier, self.results)

    def test_rejects_missing_or_misbound_journal_evidence(self) -> None:
        """The exact wire request needs a result for the same response and path."""
        for results in (
            self.results[:1],
            [self.results[0], {"details": {**self.reads[1], "path": self.pool}}],
        ):
            with (
                self.subTest(results=results),
                self.assertRaises(self.live.AcceptanceError),
            ):
                self.live.check_requests(self.turn, "", self.reads, [], results)

    def test_reuses_prior_evidence_only_once(self) -> None:
        """One earlier lookup cannot witness two required reads."""
        expected = self.lab.Expected("GET", self.pool, 200)
        self.live.check_requests(
            self.lab.Turn((), (expected,), reuse=True), "", [], self.reads, []
        )
        with self.assertRaises(self.live.AcceptanceError):
            self.live.check_requests(
                self.lab.Turn((), (expected, expected), reuse=True),
                "",
                [],
                self.reads,
                [],
            )

    def test_rejects_a_cursor_from_another_namespace(self) -> None:
        """A continuation must use a cursor from an observed page in the same scope."""
        initial = "/api/data/namespaces/demo/audit_logs"
        response = {"path": initial, "cursor": "opaque-cursor"}
        observed = {"path": initial + "/scroll", "body": {"scroll_id": "opaque-cursor"}}
        self.live.check_audit_cursor(observed, [response])
        unrelated = {**response, "path": initial.replace("/demo/", "/other/")}
        with self.assertRaises(self.live.AcceptanceError):
            self.live.check_audit_cursor(observed, [unrelated])
