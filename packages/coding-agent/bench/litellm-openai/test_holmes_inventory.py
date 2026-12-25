# ruff: noqa: INP001, PT009, PT027
"""Regression tests for the shipped tool audit."""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).with_name("holmes-tools")))
from inventory import core_tools, embedded_catalog, observe_state, plugin_inventory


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
                    {
                        **state,
                        "activeToolNames": ["puppeteer"],
                        "discoverableToolNames": ["puppeteer"],
                        "dumpTools": [tool],
                    }
                ),
            },
        )
        browser = rows[0]
        poll = rows[1]
        self.assertEqual(browser["id"], "xcsh/browser")
        self.assertEqual(browser["name"], "puppeteer")
        self.assertEqual(browser["registered_in"], ["progressive", "eager"])
        self.assertEqual(browser["active_in"], ["eager"])
        self.assertEqual(browser["description"], {"eager": "Inspect a page"})
        self.assertEqual(set(browser["schema_sha256"]), {"eager"})
        self.assertEqual(browser["discoverability_observed_in"], ["eager"])
        self.assertEqual(browser["discoverable_in"], ["eager"])
        self.assertEqual(poll["discoverability_observed_in"], ["eager"])
        self.assertEqual(poll["discoverable_in"], [])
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

    def test_plugin_profiles_bind_deferred_tool_to_selected_schema(self) -> None:
        """Check progressive registration and exact-name activation separately."""
        empty = observe_state(
            {"registeredToolNames": [], "activeToolNames": [], "dumpTools": []}
        )
        deferred = {**empty, "registered": ["fixture_lookup"]}
        active = observe_state(
            {
                "registeredToolNames": ["fixture_lookup"],
                "activeToolNames": ["fixture_lookup"],
                "dumpTools": [
                    {
                        "name": "fixture_lookup",
                        "description": "Look up a fixture SKU",
                        "parameters": {"type": "object"},
                    }
                ],
            }
        )
        entry = {
            "name": "fixture",
            "source": "./plugins/fixture",
            "version": "1.0.0",
            "extensions": ["index.ts"],
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            plugin = root / "plugins/fixture"
            plugin.mkdir(parents=True)
            (plugin / "package.json").write_text("{}", encoding="utf-8")
            (plugin / "index.ts").write_text(
                "export default () => {};\n", encoding="utf-8"
            )
            with patch(
                "inventory.session", side_effect=[active, deferred, active]
            ) as probe:
                row = plugin_inventory(
                    root, entry, Path("/xcsh"), {"eager": empty, "progressive": empty}
                )
            self.assertEqual(probe.call_args.kwargs["tools"], ["fixture_lookup"])
        self.assertEqual(row["registration"], "observed")
        self.assertEqual(row["failed_profiles"], [])
        tool = row["tools"][0]
        self.assertEqual(tool["registered_in"], ["eager", "progressive", "explicit"])
        self.assertEqual(tool["active_in"], ["eager", "explicit"])
        self.assertEqual(
            tool["schema_sha256"],
            dict.fromkeys(("eager", "explicit"), active["schemas"]["fixture_lookup"]),
        )


if __name__ == "__main__":
    unittest.main()
