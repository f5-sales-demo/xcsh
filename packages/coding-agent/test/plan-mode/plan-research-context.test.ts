import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { projectPlanResearchContext } from "../../src/plan-mode/state";

const user = { role: "user", content: "Plan the change.", timestamp: 0 } satisfies AgentMessage;
const round = (id: string) =>
	[
		{ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }] },
		{ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: "research result" }] },
	] as AgentMessage[];

describe("Plan Mode research context", () => {
	it("adds a decision reminder to the request after three research rounds", () => {
		const messages = [user, ...round("1"), ...round("2"), ...round("3")];
		const projected = projectPlanResearchContext(messages);
		expect(projected.slice(0, -1)).toEqual(messages.slice(0, -1));
		expect(projected.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: "3",
			content: [
				{ type: "text", text: "research result" },
				{ type: "text", text: expect.stringContaining("ask through request_user_input now") },
			],
		});
		expect(messages.at(-1)).toMatchObject({ content: [{ type: "text", text: "research result" }] });
	});

	it("starts a fresh research sequence after a user answer", () => {
		const answer = { ...round("question")[1], toolName: "request_user_input" } as AgentMessage;
		const messages = [user, ...round("1"), ...round("2"), answer, ...round("3")];
		expect(projectPlanResearchContext(messages)).toBe(messages);
	});
});
