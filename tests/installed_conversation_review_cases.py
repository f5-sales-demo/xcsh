"""Review evidence tests for the deterministic installed conversation controller."""

import json
import unittest
from unittest.mock import Mock, patch

from scripts.installed_agent_acceptance.common import AcceptanceError, Json
from scripts.installed_agent_acceptance.conversation_review import prepare_approval
from scripts.installed_agent_acceptance.xc_api_cases import catalog_case


class ConversationReviewTest(unittest.TestCase):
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
