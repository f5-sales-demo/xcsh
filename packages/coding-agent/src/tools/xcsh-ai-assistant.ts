import type { AgentTool, AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import { type Static, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { formatAIAssistantResult, getAIAssistantConversation } from "../services/ai-assistant";
import type { ToolSession } from "./index";

const schema = Type.Object({ question: Type.String({ minLength: 1 }) }, { additionalProperties: false });
type AIAssistantToolResult = AgentToolResult<unknown> & { isError?: boolean };

/** Read-only F5 XC platform assistant. Suggested actions are returned as text only. */
export class XcshAIAssistantTool implements AgentTool<typeof schema> {
	readonly name = "xcsh_ai_assistant";
	readonly label = "F5 XC AI Assistant";
	readonly description =
		"Ask the F5 Distributed Cloud AI Assistant about WAAP requests, security events, MCN site posture, or supported XC documentation. Use for explicit assistant requests and relevant XC questions. Read-only: never executes suggested actions. The question argument is a routing hint; the harness uses the exact active human input, supplies context and namespace, selects prior turn context, validates the request, and interprets the response. Do not compose API JSON or prior turns; do not guess an API limit.";
	readonly parameters = schema;
	readonly strict = false;
	readonly concurrency = "exclusive";

	constructor(private readonly session: ToolSession) {}

	async execute(_id: string, args: Static<typeof schema>, signal?: AbortSignal): Promise<AIAssistantToolResult> {
		if (!Value.Check(schema, args)) throw new Error("Enter a question for the F5 XC AI Assistant.");
		const humanQuestion = this.session.getActiveHumanQuestion?.();
		if (!humanQuestion?.trim()) throw new Error("AI Assistant requires an active human question.");
		const owner = this.session.getSessionManager?.();
		if (!owner) throw new Error("AI Assistant session ownership is unavailable.");
		const service = this.session.getContextService ? await this.session.getContextService() : null;
		if (!service) throw new Error("AI Assistant context service is unavailable.");
		const result = await getAIAssistantConversation(owner).ask(service, humanQuestion, signal);
		return {
			content: [{ type: "text", text: formatAIAssistantResult(result) }],
			details: result.detail,
			isError: result.isError,
		};
	}
}
