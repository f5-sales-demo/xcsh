import { describe, expect, test } from "bun:test";
import { getAIAssistantConversation } from "../../src/services/ai-assistant";
import { type AIAssistantAdmission, admitAIAssistantQuestion } from "../../src/services/ai-assistant-admission";
import { executeBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";
import { XcshAIAssistantTool } from "../../src/tools/xcsh-ai-assistant";

function setup() {
	const calls: unknown[] = [];
	let admission: AIAssistantAdmission = admitAIAssistantQuestion(
		"Ask the F5 XC AI Assistant: How do I investigate HTTP request logs?",
	);
	const owner = { getSessionId: () => "session-1", getCwd: () => "/tmp" };
	const context = {
		getStatus: () => ({
			activeContextName: "f5-lab",

			activeContextUrl: "https://lab.example.test",
			activeContextTenant: "example-lab",
			activeContextNamespace: "example-lab",
			activationGeneration: 1,
		}),
		getActiveApiClient: () => ({
			postJsonOnce: async (_path: string, body: unknown) => {
				calls.push(body);
				return {
					status: 200,
					body: { query_id: "id-1", generic_response: { summary: "<p>Lab answer</p>", is_error: false } },
				};
			},
		}),
	};
	return {
		calls,
		owner,
		context,
		getAdmission: () => (admission.kind === "ask" ? admission : undefined),
		setHumanQuestion: (value: string) => (admission = admitAIAssistantQuestion(value)),
	};
}

describe("AI Assistant entry points", () => {
	test("the tool returns the shared query service result", async () => {
		const f = setup();
		const tool = new XcshAIAssistantTool({
			getSessionManager: () => f.owner,
			getContextService: async () => f.context,
			getActiveAIAssistantAdmission: f.getAdmission,
		} as never);
		const result = await tool.execute("call-1", { question: "Model paraphrase" });
		expect(result.content[0]).toEqual({ type: "text", text: expect.stringContaining("Lab answer") });
		await expect(tool.execute("duplicate", { question: "Same human turn" })).rejects.toThrow("already used");
		const question = "Explain request 00000000-0000-4000-8000-f44fac7dd7bf.";
		f.setHumanQuestion(`Please ask the F5 XC AI Assistant: ${question}`);
		await tool.execute("call-2", { question: "Explain a different event." });
		const waap =
			"Show blocked POST requests for the last 24 hours for load balancer example-lb in namespace example-lab.";
		f.setHumanQuestion(`Ask the F5 XC AI Assistant: ${waap}`);
		await tool.execute("call-3", { question: "Show requests for the last 7 days for example-lb." });
		expect(f.calls).toEqual([
			{ current_query: "How do I investigate HTTP request logs?", namespace: "example-lab" },
			{ current_query: question, namespace: "example-lab" },
			{ current_query: waap, namespace: "example-lab" },
		]);
	});

	test("refuses a model tool call without an active human question", async () => {
		const f = setup();
		const tool = new XcshAIAssistantTool({
			getSessionManager: () => f.owner,
			getContextService: async () => f.context,
			getActiveAIAssistantAdmission: () => undefined,
		} as never);
		await expect(tool.execute("call-1", { question: "Model-invented request" })).rejects.toThrow("human question");
		expect(f.calls).toHaveLength(0);
	});

	test("the slash command asks directly and reset clears the same conversation", async () => {
		const f = setup();
		const status: string[] = [];
		const errors: string[] = [];
		const editor = { setText: (_value: string) => {} };
		const runtime = {
			ctx: {
				sessionManager: f.owner,
				session: {
					hasAuthenticatedXcContext: () => true,
					promptAIAssistant: (question: string) => getAIAssistantConversation(f.owner).ask(f.context, question),
				},
				editor,
				showStatus: (message: string) => status.push(message),
				showError: (message: string) => errors.push(message),
			},
		};
		expect(
			await executeBuiltinSlashCommand("/ai-assistant How do I investigate HTTP request logs?", runtime as never),
		).toBe(true);
		expect(f.calls).toEqual([{ current_query: "How do I investigate HTTP request logs?", namespace: "example-lab" }]);
		expect(await executeBuiltinSlashCommand("/ai-assistant reset", runtime as never)).toBe(true);
		expect(status.at(-1)).toContain("cleared");
		expect(errors).toEqual([]);
		expect(getAIAssistantConversation(f.owner).lastResult).toBeNull();
	});
});
