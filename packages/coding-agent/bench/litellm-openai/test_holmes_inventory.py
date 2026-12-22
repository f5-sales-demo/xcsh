# ruff: noqa: INP001, PT009, PT027
"""Regression tests for the shipped tool audit."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).with_name("holmes-tools")))
from inventory import core_tools, embedded_catalog, observe_state


class InventoryTests(unittest.TestCase):
    """Keep absence, registration and model-visible schemas distinguishable."""

    def test_deferred_schema_is_absent_until_active(self) -> None:
        """Read the description and schema only from the model-visible set."""
        tool = {"name": "puppeteer", "description": "Inspect a page", "parameters": {}}
        state = {"registeredToolNames": ["puppeteer"], "activeToolNames": []}
        rows = core_tools(
            ["browser", "poll"],
            [],
            {
                "progressive": observe_state({**state, "dumpTools": []}),
                "eager": observe_state(
                    {**state, "activeToolNames": ["puppeteer"], "dumpTools": [tool]}
                ),
            },
        )
        browser, poll = rows[:2]
        self.assertEqual(browser["id"], "xcsh/browser")
        self.assertEqual(browser["name"], "puppeteer")
        self.assertEqual(browser["registered_in"], ["progressive", "eager"])
        self.assertEqual(browser["active_in"], ["eager"])
        self.assertEqual(browser["description"], {"eager": "Inspect a page"})
        self.assertEqual(set(browser["schema_sha256"]), {"eager"})
        self.assertEqual(poll["registered_in"], [])
        self.assertEqual(poll["description"], {})

    def test_reject_duplicate_model_visible_name(self) -> None:
        """Fail on conflicting definitions instead of silently choosing one."""
        tool = {"name": "read", "description": "Read a file", "parameters": {}}
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            observe_state(
                {
                    "registeredToolNames": ["read"],
                    "activeToolNames": ["read"],
                    "dumpTools": [tool, tool],
                }
            )

    def test_decode_only_the_generated_snapshot(self) -> None:
        """Preserve the catalog bytes and reject executable expressions."""
        self.assertEqual(
            embedded_catalog(
                "const builtinMarketplaceSnapshot = '{}\\n';\n"
                "export default builtinMarketplaceSnapshot;\n"
            ),
            b"{}\n",
        )
        with self.assertRaises(ValueError):
            embedded_catalog(
                "const builtinMarketplaceSnapshot = load();\n"
                "export default builtinMarketplaceSnapshot;\n"
            )


if __name__ == "__main__":
    unittest.main()
