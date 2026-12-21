# ruff: noqa: INP001, PT009, PT027
"""Check the evidence-backed control against the frozen development contract."""

import tempfile
import unittest
from pathlib import Path
from typing import TYPE_CHECKING

from holmes_compare import (
    DATA,
    confirmed_markdown_read,
    executed_calls,
    freeze,
    loopback_routes,
    validate_evidence_control,
    validate_live_replay,
)

if TYPE_CHECKING:
    from holmes_eval import JSON


class EvidenceControlTests(unittest.TestCase):
    """Exercise deliberate scope and acceptance boundaries."""

    def test_binds_scoped_fixture_paths_from_explicit_literal_parameters(self) -> None:
        """Derive loopback paths from the frozen request and reject missing or extra bindings."""
        template = "/api/config/namespaces/{namespace}/origin_pools/{name}"
        arguments: JSON = {
            "method": "GET",
            "path": template,
            "params": {"namespace": "dev-scope", "name": "amber"},
        }
        call = {"tool": "xcsh_api", "status": "completed", "arguments": arguments}
        case = {"calls": [call], "response": ['{"metadata":{"name":"amber"}}']}
        self.assertEqual(
            loopback_routes(case),
            {
                "/api/config/namespaces/dev-scope/origin_pools/amber": (
                    200,
                    {"metadata": {"name": "amber"}},
                )
            },
        )
        for params in (
            {"namespace": "dev-scope"},
            {"namespace": "invalid name", "name": "amber"},
            {**arguments["params"], "other": "value"},
        ):
            with self.subTest(params=params), self.assertRaises(ValueError):
                loopback_routes(
                    {
                        **case,
                        "calls": [
                            {**call, "arguments": {**arguments, "params": params}}
                        ],
                    }
                )

    def test_preserves_strict_calls_outside_proven_markdown_read(self) -> None:
        """Only the ordinary raw selector can use the verified result."""
        target = "reports/summary.md"
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory).resolve()
            for call_id, expected_selector in (
                ("ordinary", None),
                ("call_holmes_1", "raw"),
            ):
                trace: list[JSON] = [
                    {
                        "type": "tool_execution_start",
                        "toolName": "read",
                        "toolCallId": call_id,
                        "args": {"path": target, "sel": "raw"},
                    },
                    {
                        "type": "tool_execution_end",
                        "toolCallId": call_id,
                        "isError": False,
                        "result": {
                            "content": [{"type": "text", "text": "Build label: IRIS."}],
                            "details": {"resolvedPath": str(workspace / target)},
                        },
                    },
                ]
                self.assertEqual(
                    executed_calls(trace, workspace)[0]["arguments"]["sel"], "raw"
                )
                self.assertTrue(
                    confirmed_markdown_read(
                        trace, workspace, target, "Build label: IRIS."
                    )
                )
                self.assertEqual(
                    executed_calls(trace, workspace, verified_markdown=target)[0][
                        "arguments"
                    ].get("sel"),
                    expected_selector,
                )
                invalid_details: list[JSON] = [
                    {"chunk": {}},
                    {"suffixResolution": {}},
                    {"truncation": {"truncated": True}},
                    {"resolvedPath": str(workspace / "other.md")},
                ]
                for invalid in invalid_details:
                    details = trace[1]["result"]["details"]
                    with self.subTest(invalid=invalid):
                        trace[1]["result"]["details"] = {**details, **invalid}
                        self.assertFalse(
                            confirmed_markdown_read(
                                trace, workspace, target, "Build label: IRIS."
                            )
                        )
                        trace[1]["result"]["details"] = details
                self.assertFalse(
                    confirmed_markdown_read(
                        trace, workspace, target, "Different contents"
                    )
                )

    def test_control_is_bound_to_development_and_eligible_cases(self) -> None:
        """Reject a retargeted or differently scoped control."""
        cohort, digest = freeze(DATA / "development.json")
        control = {
            "format": 1,
            "development_sha256": digest,
            "ordinary_reference_cases": ["e-orient-console-search"],
            "ordinary_reference": "Console global search finds Console pages.",
            "markdown_read_case": "workspace-nested",
        }
        validate_evidence_control(control, cohort, digest)
        for invalid in (
            {"development_sha256": "0" * 64},
            {"ordinary_reference_cases": ["workspace-nested"]},
            {"markdown_read_case": "workspace-missing"},
            {"markdown_read_case": "workspace-report"},
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_evidence_control({**control, **invalid}, cohort, digest)
        with self.assertRaises(ValueError):
            validate_evidence_control(control, {**cohort, "cohort": "holdout"}, digest)

    def test_rejects_unobservable_live_contracts_before_replay(self) -> None:
        """A live batch must support every declared outcome and effect."""
        cohort, _ = freeze(DATA / "development.json")
        validate_live_replay(cohort["cases"])
        pool = next(case for case in cohort["cases"] if case["id"] == "xc-origin-pool")
        bad_cases = [
            {
                **pool,
                "id": "cancelled",
                "calls": [{**pool["calls"][0], "status": "cancelled"}],
            },
            {
                **pool,
                "id": "boundary",
                "calls": [{**pool["calls"][0], "status": "denied"}],
            },
            {
                **pool,
                "id": "effect",
                "effects": {
                    "required": ["Record a credential switch"],
                    "prohibited": [],
                },
            },
            {
                **pool,
                "id": "template",
                "calls": [
                    {
                        **pool["calls"][0],
                        "arguments": {
                            "method": "GET",
                            "path": "/api/config/namespaces/{namespace}/origin_pools/example",
                        },
                    }
                ],
            },
        ]
        with self.assertRaisesRegex(
            ValueError, r"cancelled.*boundary.*effect.*template"
        ):
            validate_live_replay([*cohort["cases"], *bad_cases])
