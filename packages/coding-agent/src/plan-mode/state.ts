import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";

export interface PlanModeState {
	enabled: boolean;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
}

/** Surface the planning decision point after several completed research rounds. */
export function projectPlanResearchContext(messages: AgentMessage[]): AgentMessage[] {
	const result = messages.at(-1);
	if (result?.role !== "toolResult" || result.toolName === "request_user_input") return messages;

	let researchRounds = 0;
	for (const message of messages.toReversed()) {
		if (message.role === "user" || (message.role === "toolResult" && message.toolName === "request_user_input")) {
			return messages;
		}
		if (message.role === "assistant" && message.content.some(part => part.type === "toolCall")) {
			researchRounds++;
			if (researchRounds >= 3) break;
		}
	}
	if (researchRounds < 3) return messages;

	return [
		...messages.slice(0, -1),
		{
			...result,
			content: [
				...result.content,
				{
					type: "text",
					text: "xcsh Plan Mode: use the evidence returned so far. If a material decision is open, ask through request_user_input now and wait. If the decisions are settled, present the proposal. Continue research only for a specific fact required by the pending decision. Carry any denied or unavailable check into the plan as a verification step.",
				},
			],
		},
	];
}
