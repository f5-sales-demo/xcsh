import type { AgentMessage, AgentTool } from "@f5-sales-demo/pi-agent-core";

export interface PlanModeState {
	enabled: boolean;
	workflow?: "parallel" | "iterative";
	reentry?: boolean;
}

const QUESTION_TOOL = "request_user_input";
const RESEARCH_REMINDER_ROUNDS = 3;
const RESEARCH_DECISION_ROUNDS = 5;

function completedResearchRounds(messages: readonly AgentMessage[]): number {
	if (messages.at(-1)?.role !== "toolResult") return 0;
	let rounds = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (
			message.role === "user" ||
			(message.role === "toolResult" && message.toolName === QUESTION_TOOL && !message.isError)
		)
			break;
		if (
			message.role === "assistant" &&
			message.content.some(part => part.type === "toolCall" && part.name !== QUESTION_TOOL)
		) {
			rounds++;
			if (rounds >= RESEARCH_DECISION_ROUNDS) break;
		}
	}
	return rounds;
}

/** After repeated research, the next response can ask for input or finish with the available evidence. */
export function projectPlanResearchTools(messages: readonly AgentMessage[], tools: AgentTool[]): AgentTool[] {
	return completedResearchRounds(messages) < RESEARCH_DECISION_ROUNDS
		? tools
		: tools.filter(tool => tool.name === QUESTION_TOOL);
}

/** Surface the planning decision point without changing the stored tool result. */
export function projectPlanResearchContext(messages: AgentMessage[]): AgentMessage[] {
	const result = messages.at(-1);
	if (result?.role !== "toolResult") return messages;
	const rounds = completedResearchRounds(messages);
	if (rounds < RESEARCH_REMINDER_ROUNDS) return messages;

	const instruction =
		rounds >= RESEARCH_DECISION_ROUNDS
			? "The research phase has reached its decision point. If a material decision remains, ask through request_user_input and wait. If the decisions are settled, present the proposal. Identify specific unverified facts and how to verify them. If those facts prevent a proposal, explain the blocker."
			: "Use the evidence returned so far. Ask through request_user_input now if a material decision is open. Continue research only for a specific fact required by the pending decision.";
	return [
		...messages.slice(0, -1),
		{
			...result,
			content: [...result.content, { type: "text", text: `xcsh Plan Mode: ${instruction}` }],
		},
	];
}
