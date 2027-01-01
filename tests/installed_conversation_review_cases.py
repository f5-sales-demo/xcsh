"""Review evidence tests for the deterministic installed conversation controller."""

import json
import unittest
from unittest.mock import Mock, patch

from scripts.installed_agent_acceptance.common import AcceptanceError, Json
from scripts.installed_agent_acceptance.conversation_cases import CardEvidence
from scripts.installed_agent_acceptance.conversation_review import (
    check_disclosure,
    prepare_approval,
)
from scripts.installed_agent_acceptance.xc_api_cases import catalog_case


class ConversationReviewTest(unittest.TestCase):
    def test_disclosure_follows_the_same_card_above_a_reserved_footer(self):
        terminal = Mock()
        collapsed = "Earlier turn\nHealth check · Canceled\n  + Show details\nComposer"
        expanded = "Health check · Canceled\n  - Hide details"
        footer = "↓ Back to bottom · esc"
        terminal.screen.text.return_value = collapsed

        def wait(predicate, label):
            if label == "expanded-anchored-card":
                terminal.screen.text.return_value = (
                    f"{expanded}\nUnrelated text\nComposer"
                )
                assert not predicate()
                terminal.screen.text.return_value = f"{expanded}\n{footer}\nComposer"
            else:
                assert label == "collapsed-after-scrolling"
                terminal.screen.text.return_value = collapsed
            assert predicate()

        def send(text):
            if text == "\x1b[6~":
                terminal.screen.text.return_value = "No HTTP response"

        terminal.wait.side_effect = wait
        terminal.send.side_effect = send
        check_disclosure(terminal, CardEvidence("Canceled", ("No HTTP response",)), 1)
        assert [call.args[0] for call in terminal.send.call_args_list] == [
            "\x1b[<0;3;3M\x1b[<0;3;3m",
            "\x1b[6~",
            "\x0f",
            "\x1b",
        ]

    def fixture_review(self):
        fixture = Mock(urls={"context-a": "https://127.0.0.1:7000"})
        terminal = Mock()
        turn = catalog_case("create-healthcheck", "fixture").turns[0]
        call = turn.calls[0]
        proposal_id = "00000000-0000-4000-8000-000000000001"
        phrase = f"Approve XC change {proposal_id}"
        terminal.screen.text.return_value = phrase
        proposal = {
            "id": proposal_id,
            "approval": phrase,
            "preview": f"POST https://127.0.0.1:7000{call.arguments['path']}\n"
            + json.dumps(call.arguments["payload"]),
        }
        messages: list[Json] = [
            {"role": "assistant", "content": [{"type": "toolCall", "id": "preview"}]},
            {
                "role": "toolResult",
                "toolName": "xcsh_api",
                "toolCallId": "preview",
                "details": {"mutationProposal": proposal, "writeAttempted": False},
            },
        ]
        return fixture, terminal, turn, messages

    def test_exact_approval_waits_for_a_separate_fixture_turn(self):
        fixture, terminal, turn, messages = self.fixture_review()
        target = turn.exchanges[0]
        probe = [
            {
                "method": "GET",
                "path": target.path,
                "status": 404,
                "credentialMatches": True,
            }
        ]
        approval = prepare_approval(
            fixture, terminal, turn, messages, probe, 1, scripted=True
        )
        self.assertIsNotNone(approval)  # noqa: PT009 - keep the stdlib test runner
        assert approval is not None
        assert approval.probe_index == 0
        assert approval.calls[0].arguments == approval.arguments
        terminal.send.assert_not_called()
        with patch(
            "scripts.installed_agent_acceptance.conversation_review.current_messages",
            return_value=[{"role": "assistant"}],
        ):
            assert approval.submit(fixture, terminal, Mock(), 1)[-1] == {
                "role": "assistant"
            }
        terminal.send.assert_called_once_with(approval.phrase + "\r")
        assert fixture.approved_calls is None

    def test_approval_rejects_a_wrong_fixture_or_a_preapproval_write(self):
        fixture, terminal, turn, messages = self.fixture_review()
        proposal = messages[-1]["details"]["mutationProposal"]
        original = proposal["preview"]
        proposal["preview"] = original.replace(":7000", ":7001")
        with self.assertRaises(AcceptanceError):  # noqa: PT027 - keep the stdlib runner
            prepare_approval(fixture, terminal, turn, messages, [], 1, scripted=True)
        proposal["preview"] = original
        with self.assertRaises(AcceptanceError):  # noqa: PT027 - keep the stdlib runner
            prepare_approval(
                fixture,
                terminal,
                turn,
                messages,
                [{"method": "POST", "credentialMatches": True}],
                1,
                scripted=True,
            )
        with self.assertRaises(AcceptanceError):  # noqa: PT027 - keep the stdlib runner
            prepare_approval(fixture, terminal, turn, messages, [], 1, scripted=False)
        terminal.send.assert_not_called()
