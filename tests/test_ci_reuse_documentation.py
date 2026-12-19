"""Exercise documentation producer identity and its optional polling."""

import importlib.util
import json
import time
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "ci-reuse-documentation.py"
SPEC = importlib.util.spec_from_file_location("reuse_documentation", SCRIPT)
assert SPEC is not None
assert SPEC.loader is not None
REUSE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REUSE)

REPOSITORY = "f5-sales-demo/xcsh"
REPO = f"repos/{REPOSITORY}"
SHA = "a" * 40


class DocumentationReuseTests(unittest.TestCase):
    """Check the trusted main run and current-run fallback decisions."""

    def test_exact_protected_main_push(self) -> None:
        """Require a unique exact push from the same protected repository."""
        branch = [{"protected": True, "commit": {"sha": SHA}}]
        run = {
            "id": 123,
            "event": "push",
            "head_branch": "main",
            "head_sha": SHA,
            "path": ".github/workflows/ci.yml",
            "head_repository": {"full_name": REPOSITORY},
            "repository": {"full_name": REPOSITORY},
        }
        with patch.object(
            REUSE, "api", side_effect=[branch, [{"workflow_runs": [run]}]]
        ):
            assert REUSE.protected_main_run(REPO, SHA, time.monotonic() + 10) == "123"
        for changes in (
            {"head_repository": {"full_name": "fork/xcsh"}},
            {"event": "workflow_dispatch"},
            {"head_sha": "b" * 40},
        ):
            with (
                self.subTest(changes=changes),
                patch.object(
                    REUSE,
                    "api",
                    side_effect=[branch, [{"workflow_runs": [{**run, **changes}]}]],
                ),
            ):
                assert (
                    REUSE.protected_main_run(REPO, SHA, time.monotonic() + 10) is None
                )
        with patch.object(
            REUSE, "api", return_value=[{**branch[0], "protected": False}]
        ):
            assert REUSE.protected_main_run(REPO, SHA, time.monotonic() + 10) is None

    def test_main_can_advance_past_the_source_commit(self) -> None:
        """Use one ancestry summary even when the commit list spans pages."""
        branch = {"protected": True, "commit": {"sha": "b" * 40}}
        comparison = {"merge_base_commit": {"sha": SHA}, "ahead_by": 4}
        run = {
            "id": 123,
            "event": "push",
            "head_branch": "main",
            "head_sha": SHA,
            "path": ".github/workflows/ci.yml",
            "head_repository": {"full_name": REPOSITORY},
            "repository": {"full_name": REPOSITORY},
        }
        with patch.object(
            REUSE.subprocess,
            "check_output",
            side_effect=[
                json.dumps([branch]),
                json.dumps(comparison),
                json.dumps([{"workflow_runs": [run]}]),
            ],
        ) as gh_api:
            assert REUSE.protected_main_run(REPO, SHA, time.monotonic() + 10) == "123"
        assert gh_api.call_args_list[1].args[0] == [
            "gh",
            "api",
            f"{REPO}/compare/{SHA}...main?per_page=1",
        ]
        assert "--paginate" in gh_api.call_args_list[2].args[0]

    def test_wait_only_for_main_producer(self) -> None:
        """Wait for overlapping main, and let native bootstrap proceed immediately."""
        building = {"name": REUSE.PRODUCER, "status": "in_progress"}
        finished = {**building, "status": "completed", "conclusion": "success"}
        pair = [
            {"name": f"{name}-{SHA}", "id": number, "expired": False}
            for number, name in enumerate(REUSE.INDEXES, start=1)
        ]
        with (
            patch.object(
                REUSE,
                "api",
                side_effect=[
                    [{"jobs": [building]}],
                    [{"jobs": [finished]}],
                    [{"artifacts": pair}],
                ],
            ),
            patch.object(REUSE.time, "sleep") as sleep,
        ):
            result = REUSE.artifact_ids(
                REPO, "123", SHA, time.monotonic() + 30, wait=True
            )
            assert result == dict(zip(REUSE.INDEXES.values(), (1, 2), strict=True))
            sleep.assert_called_once()
        for wait, deadline in (
            (False, time.monotonic() + 30),
            (True, time.monotonic()),
        ):
            with patch.object(REUSE, "api", return_value=[{"jobs": [building]}]) as api:
                assert REUSE.artifact_ids(REPO, "123", SHA, deadline, wait=wait) is None
                api.assert_called_once()

    def test_incomplete_or_unavailable_pairs_fall_back(self) -> None:
        """Reject failed producers, expired artifacts, and missing or ambiguous IDs."""
        finished = {
            "name": REUSE.PRODUCER,
            "status": "completed",
            "conclusion": "success",
        }
        pair = [
            {"name": f"{name}-{SHA}", "id": number, "expired": False}
            for number, name in enumerate(REUSE.INDEXES, start=1)
        ]
        for artifacts in (
            pair[:1],
            [*pair, pair[0]],
            [{**pair[0], "expired": True}, pair[1]],
        ):
            with patch.object(
                REUSE,
                "api",
                side_effect=[[{"jobs": [finished]}], [{"artifacts": artifacts}]],
            ):
                assert (
                    REUSE.artifact_ids(
                        REPO, "123", SHA, time.monotonic() + 10, wait=False
                    )
                    is None
                )
        with patch.object(
            REUSE,
            "api",
            return_value=[{"jobs": [{**finished, "conclusion": "failure"}]}],
        ):
            assert (
                REUSE.artifact_ids(REPO, "123", SHA, time.monotonic() + 10, wait=True)
                is None
            )

    def test_tagged_documentation_miss_enables_the_pinned_cache(self) -> None:
        """Reach the pinned cache when protected main delegated its producer."""
        workflow = (SCRIPT.parents[1] / ".github/workflows/ci.yml").read_text(
            encoding="utf-8"
        )
        job = workflow.split("\n  prepare-documentation-index:\n", 1)[1].split(
            "\n  build-release:\n", 1
        )[0]
        reuse = job.index("id: reuse-indexes")
        cache = job.index("name: Select the exact cache key for both compressed pins")
        assert reuse < cache
        assert (
            "name: Select the exact cache key for both compressed pins\n"
            "        if: steps.reuse-indexes.outputs.reused != 'true'" in job
        )
        assert "if: steps.index-cache-key.outputs.key != ''" in job
        assert (
            "if: steps.restore-index-cache.outcome == 'success' && "
            "steps.restore-index-cache.outputs.cache-hit == 'true'" in job
        )
        assert (
            "name: Generate canonical documentation indexes\n"
            "        if: steps.reuse-indexes.outputs.reused != 'true' && "
            "steps.verify-index-cache.outcome != 'success'" in job
        )
        skipped = {
            "name": REUSE.PRODUCER,
            "status": "completed",
            "conclusion": "skipped",
        }
        with patch.object(REUSE, "api", return_value=[{"jobs": [skipped]}]) as api:
            assert (
                REUSE.artifact_ids(REPO, "123", SHA, time.monotonic() + 10, wait=True)
                is None
            )
            api.assert_called_once()
