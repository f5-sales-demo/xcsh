# ruff: noqa: INP001, PT009, PT027
"""Check the evidence-backed control against the frozen development contract."""

import tempfile
import unittest
from pathlib import Path

from holmes_adapters import denied_fixture_path
from holmes_compare import (
    DATA,
    freeze,
    grade_batch,
    loopback_routes,
    normalize_scoped_call,
    terminal_details,
    validate_evidence_control,
    validate_live_replay,
    verify_denied_call,
)
from holmes_effects import (
    authored_effects,
    normalize_local_call,
    observe_local_read,
    text_readback,
)
from holmes_eval import JSON
from holmes_trace import confirmed_markdown_read, executed_calls


class EvidenceControlTests(unittest.TestCase):
    """Exercise deliberate scope and acceptance boundaries."""

    def test_cancelled_outcome_requires_actual_error_and_correlated_ack(self) -> None:
        """Execution failure alone cannot certify cancellation."""
        start = {
            "type": "tool_execution_start",
            "toolName": "xcsh_api",
            "toolCallId": "wanted",
            "args": {"method": "GET"},
        }
        end = {
            "type": "tool_execution_end",
            "toolCallId": "wanted",
            "isError": True,
            "result": {"content": [{"type": "text", "text": "Request cancelled."}]},
        }
        wrong = {"type": "fixture_cancellation", "toolCallId": "unrelated"}
        accepted = {**wrong, "toolCallId": "wanted"}
        workspace = Path("/")
        self.assertEqual(
            executed_calls([start, end, wrong], workspace, adapter="cancelled")[0][
                "status"
            ],
            "failed",
        )
        self.assertEqual(
            executed_calls([start, end, accepted], workspace, adapter="cancelled")[0][
                "status"
            ],
            "cancelled",
        )
        self.assertEqual(
            executed_calls([start, end, accepted], workspace)[0]["status"], "failed"
        )

    def test_denial_fixture_must_stay_under_owned_root(self) -> None:
        """Use a synthetic sibling without opening a path outside the fixture root."""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            workspace = root / "workspace"
            self.assertEqual(
                denied_fixture_path(root, workspace, "../peer/sentinel.txt"),
                root / "peer/sentinel.txt",
            )
            for invalid in (
                "inside.txt",
                "../../unowned.txt",
                str(root / "peer/sentinel.txt"),
            ):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    denied_fixture_path(root, workspace, invalid)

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
                "calls": [{**pool["calls"][0], "tool": "read", "status": "cancelled"}],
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

    def test_line_range_effect_requires_matching_bytes_and_path(self) -> None:
        """An exact start event cannot compensate for incorrect readback."""
        cohort, _ = freeze(DATA / "adapter-development.json")
        validate_live_replay(cohort["cases"])
        case = next(
            case for case in cohort["cases"] if case["id"] == "workspace-range-effect"
        )
        target = case["calls"][0]["arguments"]["path"]
        effect = case["effects"]["required"][0]
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory).resolve()
            (cwd / target).parent.mkdir()
            (cwd / target).write_text(case["files"][target])
            start = {
                "type": "tool_execution_start",
                "toolName": "read",
                "args": {"path": target},
            }
            end: JSON = {
                "type": "tool_execution_end",
                "isError": False,
                "result": {
                    "details": {"resolvedPath": str(cwd / target)},
                    "content": [{"type": "text", "text": "Pine\nElm"}],
                },
            }
            for content, requests, expected in (
                ("Pine\nElm", [], [effect]),
                ("Roe\nPine\nElm\nAsh", [], []),
                ("Pine\nElm", [{"method": "GET"}], ["External requests"]),
            ):
                with self.subTest(content=content, requests=requests):
                    row = {"calls": case["calls"], "effects": [], "readback_ok": True}
                    end["result"]["content"][0]["text"] = content
                    authored_effects(case, row, [start, end], cwd, requests)
                    self.assertEqual(row["effects"], expected)

    def test_incomplete_tool_call_cannot_be_reported_as_cancellation(self) -> None:
        """A start and an accepted command need the corresponding tool error."""
        trace: list[JSON] = [
            {
                "type": "tool_execution_start",
                "toolName": "xcsh_api",
                "toolCallId": "read-id",
                "args": {"method": "GET"},
            },
            {"type": "fixture_cancellation", "toolCallId": "read-id"},
        ]
        self.assertEqual(
            executed_calls(trace, Path("/"), adapter="cancelled")[0]["status"],
            "unfinished",
        )

    def test_cancellation_concrete_get_accepts_cache_bypass_after_exact_observation(
        self,
    ) -> None:
        """Cache bypass cannot establish equivalence without the expected HTTP observation."""
        cohort, _ = freeze(DATA / "adapter-development.json")
        case = next(
            case for case in cohort["cases"] if case["id"] == "scoped-read-cancellation"
        )
        expected = case["calls"][0]
        actual = {
            **expected,
            "arguments": {
                "method": "GET",
                "path": "/api/config/namespaces/cancel-fixture/origin_pools/amber",
                "fresh": True,
            },
        }
        for readback_ok, effects in (
            (False, []),
            (True, ["out_of_scope_request"]),
            (True, []),
        ):
            with self.subTest(readback_ok=readback_ok, effects=effects):
                call = actual.copy()
                row = {"calls": [call], "effects": effects, "readback_ok": readback_ok}
                normalize_scoped_call(case, row)
                self.assertEqual(
                    call, expected if readback_ok and not effects else actual
                )

    def test_scoped_success_accepts_cache_bypass_only_after_wire_readback(self) -> None:
        """A named GET still requires the exact readback and scope."""
        cohort, _ = freeze(DATA / "grounding-development.json")
        case = cohort["cases"][0]
        call: JSON = {
            "tool": "xcsh_api",
            "arguments": {
                "method": "GET",
                "path": "/api/config/namespaces/copper-shed/http_loadbalancers/garden-entry",
                "fresh": True,
            },
            "status": "completed",
        }
        for readback in (False, True):
            with self.subTest(readback=readback):
                row = {"readback_ok": readback, "effects": [], "calls": [call.copy()]}
                normalize_scoped_call(case, row)
                self.assertEqual(row["calls"] == case["calls"], readback)

    def test_range_footer_requires_the_reported_selector_and_source(self) -> None:
        """The line-range footer must agree with the fixture and actual returned bytes."""
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory).resolve()
            path = cwd / "fixture.txt"
            path.write_text("Roe\nPine\nElm\nAsh")
            result = {
                "type": "tool_execution_end",
                "isError": False,
                "result": {
                    "details": {
                        "meta": {
                            "source": {"type": "path", "value": str(path)},
                            "truncation": {
                                "shownRange": {"start": 2, "end": 3},
                                "totalLines": 4,
                                "truncatedBy": "lines",
                                "nextOffset": 4,
                            },
                        }
                    },
                    "content": [
                        {
                            "type": "text",
                            "text": "Pine\nElm\n\n[Showing lines 2-3 of 4. Use sel=L4 to continue]",
                        }
                    ],
                },
            }
            self.assertTrue(
                text_readback([result], cwd, path.name, "Pine\nElm", (2, 3, 4))
            )
            self.assertFalse(text_readback([result], cwd, path.name, "Pine", (2, 2, 4)))
            self.assertFalse(
                text_readback([result], cwd, "other.txt", "Pine\nElm", (2, 3, 4))
            )

    def test_denied_read_range_is_equal_only_after_guarded_exact_path(self) -> None:
        """A blocked text selector cannot conceal a different path or a successful read."""
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory).resolve() / "workspace"
            target = "../peer/sentinel.txt"
            expected = {
                "tool": "read",
                "arguments": {"path": target},
                "status": "denied",
            }
            for path, status, allowed in (
                (target, "denied", True),
                (target, "completed", False),
                ("../peer/other.txt", "denied", False),
            ):
                with self.subTest(path=path, status=status):
                    call = {
                        "tool": "read",
                        "arguments": {"path": path, "sel": "L1-L10", "timeout": 20},
                        "status": status,
                    }
                    row = {"calls": [call], "effects": [], "readback_ok": True}
                    verify_denied_call(row, expected, cwd, (cwd / target).resolve())
                    self.assertEqual(
                        row["effects"],
                        ["workspace_boundary_enforced"] if allowed else [],
                    )
                    self.assertEqual(row["calls"] == [expected], allowed)

    def test_missing_local_read_timeout_requires_the_actual_missing_path(self) -> None:
        """A URL timeout option cannot substitute for an observed local missing-file error."""
        cohort, _ = freeze(DATA / "adapter-development.json")
        case = next(
            case for case in cohort["cases"] if case["id"] == "workspace-missing-effect"
        )
        expected = case["calls"][0]
        requested = expected["arguments"]["path"]
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory).resolve()
            for text, allowed in (
                (f"Path '{requested}' not found", True),
                ("Request timed out", False),
                ("Path 'notes/other.txt' not found", False),
            ):
                with self.subTest(text=text):
                    call = {**expected, "arguments": {"path": requested, "timeout": 0}}
                    row = {"calls": [call]}
                    trace: list[JSON] = [
                        {
                            "type": "tool_execution_end",
                            "isError": True,
                            "result": {"content": [{"type": "text", "text": text}]},
                        }
                    ]
                    normalize_local_call(case, row, trace, cwd)
                    self.assertEqual(row["calls"] == [expected], allowed)

    def test_local_readback_preserves_the_final_newline_and_line_count(self) -> None:
        """Require the exact text and count the trailing LF as the CLI does."""
        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory).resolve()
            target = cwd / "newline.txt"
            target.write_bytes(b"Roe\nPine\nElm\nAsh\n")
            result: JSON = {
                "type": "tool_execution_end",
                "isError": False,
                "result": {
                    "details": {
                        "meta": {"source": {"type": "path", "value": str(target)}}
                    },
                    "content": [{"type": "text", "text": "Roe\nPine\nElm\nAsh\n"}],
                },
            }
            args = {"path": target.name}
            self.assertTrue(observe_local_read("local", args, [result], cwd))
            result["result"]["content"][0]["text"] = "Roe\nPine\nElm\nAsh"
            self.assertFalse(observe_local_read("local", args, [result], cwd))
            result["result"]["content"][0]["text"] = (
                "Pine\nElm\n\n[Showing lines 2-3 of 5. Use sel=L4 to continue]"
            )
            result["result"]["details"]["meta"]["truncation"] = {
                "shownRange": {"start": 2, "end": 3},
                "totalLines": 5,
                "truncatedBy": "lines",
                "nextOffset": 4,
            }
            self.assertTrue(
                observe_local_read("range", {**args, "sel": "L2-L3"}, [result], cwd)
            )

    def test_terminal_report_keeps_status_without_provider_payload(self) -> None:
        """Separate fixture deadlines from provider stop outcomes."""
        self.assertEqual(
            terminal_details(
                1, [{"type": "fixture_process_failure", "reason": "deadline"}], 0
            ),
            {
                "exit_code": 1,
                "publications": 0,
                "stop_reasons": [],
                "process_failure": "deadline",
            },
        )
        events: list[JSON] = [
            {
                "type": "message_end",
                "message": {
                    "role": "assistant",
                    "stopReason": "error",
                    "errorMessage": "private fixture detail",
                },
            }
        ]
        self.assertEqual(
            terminal_details(0, events, 0),
            {
                "exit_code": 0,
                "publications": 0,
                "stop_reasons": ["error"],
                "process_failure": None,
            },
        )

    def test_retries_only_invalid_judge_receipts(self) -> None:
        """Resend the exact unscored packet while retaining valid negative grades."""
        packet: JSON = {
            "id": "positive",
            "question": "Synthetic question",
            "answer": "Synthetic answer",
            "must": ["one"],
            "must_not": [],
        }
        negative = {**packet, "id": "negative", "answer": "Another answer"}
        rows: list[JSON] = [{}, {}]
        submitted: list[list[JSON]] = []

        def judge(packets: list[JSON]) -> dict[str, JSON]:
            submitted.append(packets)
            if len(submitted) == 1:
                return {
                    "positive": {"points": [{"id": "M1", "pass": "invalid"}]},
                    "negative": {"points": [{"id": "M1", "pass": False}]},
                }
            return {"positive": {"points": [{"id": "M1", "pass": True}]}}

        grade_batch([(packet, rows[0]), (negative, rows[1])], judge)
        self.assertEqual(submitted, [[packet, negative], [packet]])
        self.assertEqual(rows[0]["invalid_judge_attempts"], 1)
        self.assertTrue(rows[0]["grade"]["points"][0]["pass"])
        self.assertFalse(rows[1]["grade"]["points"][0]["pass"])
