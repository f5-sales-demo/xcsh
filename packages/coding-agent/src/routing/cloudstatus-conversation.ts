import type { AgentMessage } from "@f5-sales-demo/pi-agent-core";
import { isCloudstatusReport } from "../services/cloudstatus/briefing";
import { analyzeCapabilityRequest } from "./capability-classification";
import { CLOUDSTATUS_TOOL_NAME, type CloudstatusRequest } from "./cloudstatus-intent";

const contextTurns = 5;

/** Anchor elliptical requests to a single successful F5 public status read on this branch. */
export function recentCloudstatusRequest(messages: readonly AgentMessage[]): CloudstatusRequest | undefined {
	const users: number[] = [];
	for (let index = messages.length - 1; index >= 0 && users.length < contextTurns; index--) {
		if (messages[index]?.role === "user") users.unshift(index);
	}
	let cloudstatus: CloudstatusRequest | undefined;
	for (const [ordinal, start] of users.entries()) {
		const previous = cloudstatus;
		cloudstatus = undefined;
		const user = messages[start];
		if (user?.role !== "user" || user.synthetic) continue;
		const question =
			typeof user.content === "string" ? user.content : user.content.find(part => part.type === "text")?.text;
		if (!question) continue;
		const turn = messages.slice(start + 1, users[ordinal + 1] ?? messages.length);
		const [result, ...otherResults] = turn.filter(message => message.role === "toolResult");
		if (!result || otherResults.length || result.toolName !== CLOUDSTATUS_TOOL_NAME || result.isError) continue;
		const report = result.details;
		if (!isCloudstatusReport(report) || (!report.briefing && !report.historySources?.length)) continue;
		const [clause, ...otherClauses] = analyzeCapabilityRequest(question, false, false, {
			cloudstatus: previous,
		}).clauses;
		const request = clause?.cloudstatus;
		if (!request || otherClauses.length || request.intent.provider !== "f5") continue;
		if (request.intent.operation !== report.operation || (request.intent.query ?? "") !== report.query) continue;
		const matchingCall = turn.some(
			message =>
				message.role === "assistant" &&
				message.content.some(
					part =>
						part.type === "toolCall" &&
						part.id === result.toolCallId &&
						part.name === CLOUDSTATUS_TOOL_NAME &&
						part.arguments.provider === "f5" &&
						part.arguments.operation === report.operation &&
						(part.arguments.query ?? "") === report.query,
				),
		);
		if (matchingCall) cloudstatus = request;
	}
	return cloudstatus;
}
