"""Check exact fixture identities in live mutation answers."""

import importlib
import re
import sys
import unittest
from typing import Any
from unittest.mock import patch


@unittest.skipUnless(sys.version_info >= (3, 11), "live driver requires Python 3.11")
class LiveMutationReplyTests(unittest.TestCase):
    """Exercise answer evidence without opening Herdr or sending an XC request."""

    def test_preserves_the_hyphenated_fixture_identity(self) -> None:
        """Keep exact names when verifying the independent resource reference."""
        runner = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_mutation_live"
        )
        name = "xcsh-qa-healthcheck-0123456789ab"
        reply = f"The origin pool references `{name}` in this namespace."
        with patch(
            "scripts.installed_agent_acceptance.xc_mutation_live.screen",
            return_value=reply,
        ):
            runner.check_reply(
                "fixture-pane",
                {"content": [{"type": "text", "text": reply}]},
                (re.escape(name),),
            )

    def test_audit_binds_both_field_changes_to_one_successful_update(self) -> None:
        """Reject failed, unrelated and incomplete audit rows."""
        runner = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_remediation_audit"
        )
        diff = '- "path": "/ready",\n+ "path": "/healthz",\n- "interval": 17,\n+ "interval": 23,'
        row = {
            "object_namespace": "demo",
            "object_name": "owned-check",
            "object_type": "ves.io.schema.healthcheck.Object",
            "rpc": "Healthcheck.Replace",
            "rsp_code": 200,
            "oper_diff": diff,
        }
        assert runner.independent_update(row, "demo", "owned-check")
        for change in (
            {"rsp_code": 403},
            {"object_namespace": "other"},
            {"object_name": "other"},
            {"rpc": "Healthcheck.Get"},
            {"oper_diff": diff.replace('+ "interval": 23,', "")},
        ):
            with self.subTest(change=change):
                assert not runner.independent_update(
                    {**row, **change}, "demo", "owned-check"
                )

    def test_certificate_audit_waits_for_recovery_within_the_job_budget(self) -> None:
        """Use the matching completion and verify public TLS after the retry."""
        runner = importlib.import_module(
            "scripts.installed_agent_acceptance.xc_auto_cert_live"
        )
        tls = [{"host": "app.example.test", "status": "verified"}]
        details: dict[str, Any] = {
            "jobId": "bg_1",
            "certificate": {
                "attempts": 4,
                "status": "valid",
                "tls": tls,
                "tlsHistory": [
                    {"elapsedSeconds": 120, "targets": [{"status": "failed"}]},
                    {"elapsedSeconds": 180, "targets": tls},
                ],
            },
        }
        journal = [
            {"customType": "async-result", "details": {**details, "jobId": "bg_2"}},
            {"customType": "async-result", "details": details},
        ]
        receipt: dict[str, Any] = {}
        with (
            patch.object(runner.time, "monotonic", return_value=200),
            patch.object(runner, "read_entries", return_value=journal),
            patch.object(
                runner, "wait", side_effect=lambda predicate, *_: predicate()
            ) as wait,
            patch.object(
                runner, "verify_public_tls", return_value={"status": "verified"}
            ),
        ):
            assert runner.verify_issued_job(
                "app.example.test",
                "journal",
                {"jobId": "bg_1", "jobBudgetSeconds": 600},
                100,
                receipt,
            )
            assert wait.call_args.args[1] == 530
        assert (
            receipt["jobCompletion"]["tlsHistory"]
            == details["certificate"]["tlsHistory"]
        )
        assert receipt["publicTls"]["status"] == "verified"
