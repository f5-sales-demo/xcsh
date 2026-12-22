"""Check exact fixture identities in live mutation answers."""

import re
import sys
import unittest
from unittest.mock import patch

if sys.version_info >= (3, 11):  # noqa: UP036 - macOS also runs installed acceptance with Python 3.9.
    from scripts.installed_agent_acceptance.xc_mutation_live import check_reply


@unittest.skipUnless(sys.version_info >= (3, 11), "live driver requires Python 3.11")
class LiveMutationReplyTests(unittest.TestCase):
    """Exercise answer evidence without opening Herdr or sending an XC request."""

    def test_preserves_the_hyphenated_fixture_identity(self) -> None:
        """Keep exact names when verifying the independent resource reference."""
        name = "xcsh-qa-healthcheck-0123456789ab"
        reply = f"The origin pool references `{name}` in this namespace."
        with patch(
            "scripts.installed_agent_acceptance.xc_mutation_live.screen",
            return_value=reply,
        ):
            check_reply(
                "fixture-pane",
                {"content": [{"type": "text", "text": reply}]},
                (re.escape(name),),
            )
