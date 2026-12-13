"""Regressions for reviewed system-prompt fidelity authorities."""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType
from unittest.mock import patch

from scripts import check_docs_quality as checker
from scripts.check_docs_quality import _check_fidelity

ROOT = Path(__file__).resolve().parents[1]
CONCEPT_ID = "lc-0b4a5e9e6d6b1446"
SOURCE = "packages/coding-agent/src/prompts/system/system-prompt.md"
TEST = "packages/coding-agent/test/system-prompt-templates.test.ts"


class ReviewedAuthorityTests(unittest.TestCase):
    def generator(self, root: Path) -> ModuleType:
        spec = importlib.util.spec_from_file_location(
            "reviewed_fidelity_generator", ROOT / "scripts/generate_docs_fidelity.py"
        )
        assert spec is not None
        assert spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {"check_docs_quality": checker}):
            spec.loader.exec_module(module)
        module.__dict__["ROOT"] = root
        return module

    def test_generator_selects_real_prompt_over_unrelated_role_token(self) -> None:
        self.check_selection("packages/coding-agent/src", SOURCE, "browser/actions.ts")

    def test_generator_selects_real_behavior_tests_over_unrelated_role_token(
        self,
    ) -> None:
        self.check_selection("packages/coding-agent/test", TEST, "acp-agent.test.ts")

    def check_selection(self, authority: str, expected: str, unrelated: str) -> None:
        with tempfile.TemporaryDirectory(prefix="fidelity-authority-") as temporary:
            root = Path(temporary)
            selected = root / expected
            selected.parent.mkdir(parents=True)
            shutil.copyfile(ROOT / expected, selected)
            wrong = root / authority / unrelated
            wrong.parent.mkdir(parents=True, exist_ok=True)
            wrong.write_text("const role = 'unrelated';\n")
            generator = self.generator(root)
            with patch.object(
                generator, "candidate_files", return_value=(wrong, selected)
            ):
                result = generator.authority_locator(
                    authority,
                    {
                        "id": CONCEPT_ID,
                        "knowledgeSummary": "The system prompt defines `role`.",
                    },
                )
            assert result["path"] == expected
            assert result["lineEnd"] > result["lineStart"]

    def fidelity_inputs(self) -> tuple[dict, dict, dict]:
        fidelity = json.loads(
            (ROOT / ".github/docs-quality/legacy-fidelity.json").read_text()
        )
        legacy = json.loads(
            (ROOT / ".github/docs-quality/legacy-concepts.json").read_text()
        )
        evidence: dict[str, dict] = {
            identifier: {}
            for row in fidelity["concepts"]
            for identifier in row["evidenceIdentifiers"]
        }
        return fidelity, legacy, evidence

    def check_substitution(self, index: int, unrelated: str) -> None:
        fidelity, legacy, evidence = self.fidelity_inputs()
        changed = copy.deepcopy(fidelity)
        row = next(row for row in changed["concepts"] if row["id"] == CONCEPT_ID)
        row["authorityLocators"][index] = {
            "kind": "source" if index == 1 else "test",
            "path": unrelated,
            "lineStart": 1,
            "lineEnd": 1,
            "matchedToken": "role",
            "sourceDigestSha256": hashlib.sha256(
                (ROOT / unrelated).read_bytes()
            ).hexdigest(),
        }
        errors = _check_fidelity(ROOT, changed, legacy, evidence)
        assert any("reviewed fidelity authority" in error for error in errors), errors

    def test_checker_rejects_unrelated_source_with_valid_digest(self) -> None:
        self.check_substitution(1, "packages/coding-agent/src/browser/actions.ts")

    def test_checker_rejects_unrelated_tests_with_valid_digest(self) -> None:
        self.check_substitution(2, "packages/coding-agent/test/acp-agent.test.ts")

    def test_checker_requires_the_reviewed_behavior_authority(self) -> None:
        fidelity, legacy, evidence = self.fidelity_inputs()
        row = next(row for row in fidelity["concepts"] if row["id"] == CONCEPT_ID)
        row["authorityLocators"] = [
            locator for locator in row["authorityLocators"] if locator["path"] != TEST
        ]
        errors = _check_fidelity(ROOT, fidelity, legacy, evidence)
        assert any("reviewed fidelity authority" in error for error in errors), errors

    def test_generator_refuses_a_prompt_that_lost_its_reviewed_role_content(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="fidelity-authority-") as temporary:
            root = Path(temporary)
            selected = root / SOURCE
            selected.parent.mkdir(parents=True)
            selected.write_text("<role>\nunrelated role\n</role>\n")
            generator = self.generator(root)
            error_message = None
            with patch.object(generator, "candidate_files", return_value=(selected,)):
                try:
                    generator.authority_locator(
                        "packages/coding-agent/src",
                        {
                            "id": CONCEPT_ID,
                            "knowledgeSummary": "The system prompt defines `role`.",
                        },
                    )
                except ValueError as error:
                    error_message = str(error)
            assert error_message is not None
            assert "reviewed fidelity authority" in error_message


if __name__ == "__main__":
    unittest.main()
