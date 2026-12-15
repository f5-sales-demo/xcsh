import { describe, expect, test } from "bun:test";
import {
	AIAssistantConversation,
	formatAIAssistantResult,
	getAIAssistantConversation,
	isAIAssistantQuestionIntent,
} from "../../src/services/ai-assistant";

function fixture() {
	const calls: Array<{ path: string; body: unknown }> = [];
	let namespace = "example-lab";
	let generation = 1;
	let revision = 1;
	let response: unknown = {
		query_id: "query-1",
		generic_response: { summary: "<p>Check the <strong>request log</strong>.</p>", is_error: false },
		follow_up_queries: ["Why was it blocked?"],
	};
	const client = {
		postJsonOnce: async (path: string, body: unknown) => {
			calls.push({ path, body });
			return { status: 200, body: response };
		},
	};
	const context = {
		getStatus: () => ({
			activeContextName: "f5-lab",
			activeContextSource: "global",
			activeContextUrl: "https://lab.example.test",
			activeContextTenant: "example-lab",
			activeContextNamespace: namespace,
			activationGeneration: generation,
			contextRevision: revision,
		}),
		getActiveApiClient: () => client,
	};
	return {
		calls,
		context,
		client,
		setNamespace: (value: string) => (namespace = value),
		setGeneration: (value: number) => (generation = value),
		setRevision: (value: number) => (revision = value),
		setResponse: (value: unknown) => (response = value),
	};
}

describe("F5 XC AI Assistant natural-language routing", () => {
	test("recognizes explicit requests and in-scope WAAP or MCN questions", () => {
		expect(isAIAssistantQuestionIntent("Ask the F5 XC AI Assistant: How do I investigate request logs?")).toBe(true);
		expect(
			isAIAssistantQuestionIntent(
				"Show blocked POST requests for the last 24 hours for load balancer example-lb in namespace example-lab.",
			),
		).toBe(true);
		expect(isAIAssistantQuestionIntent("What is the MCN site posture of example-site?", false)).toBe(true);
		expect(
			isAIAssistantQuestionIntent(
				"Show requests from Canada in the last 24 hours for load balancer example-lb in namespace example-lab.",
			),
		).toBe(true);
		expect(isAIAssistantQuestionIntent("Explain incident 00000000-0000-4000-8000-f44fac7dd7bf.")).toBe(true);
		expect(isAIAssistantQuestionIntent("What action was taken for that security event?", true)).toBe(true);
	});

	test("keeps coding, catalog, and local commands out of the assistant route", () => {
		expect(isAIAssistantQuestionIntent("Fix the parser for security events.")).toBe(false);
		expect(isAIAssistantQuestionIntent("How do I implement a security event parser?")).toBe(false);
		expect(isAIAssistantQuestionIntent("Show the API schema for security events.")).toBe(false);
		expect(isAIAssistantQuestionIntent("/ai-assistant reset")).toBe(false);
		expect(isAIAssistantQuestionIntent("Ask the F5 XC AI Assistant:")).toBe(false);
		expect(isAIAssistantQuestionIntent("What action was taken for that event?", false)).toBe(false);
		expect(isAIAssistantQuestionIntent("What action was taken for that event?", true)).toBe(true);
	});
});

describe("F5 XC AI Assistant conversation", () => {
	test("sends the exact question to the active namespace and renders useful content", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		const result = await conversation.ask(f.context, "How do I inspect a request?");
		expect(f.calls).toEqual([
			{
				path: "/api/gen-ai/namespaces/example-lab/query",
				body: { current_query: "How do I inspect a request?", namespace: "example-lab" },
			},
		]);
		expect(result.answer).toContain("Check the request log.");
		expect(formatAIAssistantResult(result)).toContain("query-1");
		expect(formatAIAssistantResult(result)).toContain("Why was it blocked?");
	});

	test("includes one bounded prior exchange and clears it on context change or reset", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Show blocked requests for this load balancer");
		const followUp = await conversation.ask(f.context, "Why was it blocked?");
		expect((f.calls[1]!.body as { current_query: string }).current_query).toContain("Show blocked requests");
		expect((f.calls[1]!.body as { current_query: string }).current_query).toContain("Why was it blocked?");
		expect(followUp.priorExchangeIncluded).toBe(true);
		f.setNamespace("example-other-lab");
		await conversation.ask(f.context, "New context question");
		expect(f.calls[2]).toEqual({
			path: "/api/gen-ai/namespaces/example-other-lab/query",
			body: { current_query: "New context question", namespace: "example-other-lab" },
		});
		conversation.reset();
		await conversation.ask(f.context, "After reset");
		expect((f.calls[3]!.body as { current_query: string }).current_query).toBe("After reset");
	});

	test("sends unrelated self-contained questions without a prior exchange", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(
			f.context,
			"Show blocked POST requests for the last 24 hours for load balancer example-lb in namespace example-lab.",
		);
		for (const question of [
			"Explain request 00000000-0000-4000-8000-f44fac7dd7bf.",
			"Explain that security event 00000000-0000-4000-8000-f44fac7dd7bf.",
			"How do I investigate HTTP request logs?",
			"Show blocked requests for load balancer other-lb in namespace example-lab.",
		]) {
			const result = await conversation.ask(f.context, question);
			expect((f.calls.at(-1)!.body as { current_query: string }).current_query).toBe(question);
			expect(result.priorExchangeIncluded).toBe(false);
		}
	});

	test("turns a natural-language assistant request into an exact standalone question", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Show blocked requests for load balancer example-lb in namespace example-lab.");
		const question = "Explain request 00000000-0000-4000-8000-f44fac7dd7bf.";
		const result = await conversation.ask(f.context, `Please ask the F5 XC AI Assistant: ${question}`);
		expect((f.calls.at(-1)!.body as { current_query: string }).current_query).toBe(question);
		expect(result.priorExchangeIncluded).toBe(false);
	});

	test("qualifies a delegated follow-up and rejects a request without a question", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Explain security event 00000000-0000-4000-8000-f44fac7dd7bf.");
		const result = await conversation.ask(
			f.context,
			"Please ask the F5 XC AI Assistant: What action was taken for that event?",
		);
		const submitted = (f.calls.at(-1)!.body as { current_query: string }).current_query;
		expect(submitted).toContain("Current question: What action was taken for that event?");
		expect(submitted).not.toContain("Please ask the F5 XC AI Assistant");
		expect(result.priorExchangeIncluded).toBe(true);
		await expect(conversation.ask(f.context, "Ask the F5 XC AI Assistant:")).rejects.toThrow("question");
		expect(f.calls).toHaveLength(2);
	});

	test("removes tool delegation wording before deciding whether a question is a follow-up", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Show blocked requests for load balancer example-lb in namespace example-lab.");
		const question = "How do I investigate HTTP request logs?";
		const result = await conversation.ask(
			f.context,
			`Use xcsh_ai_assistant to answer this F5 XC question: ${question}`,
		);
		expect((f.calls.at(-1)!.body as { current_query: string }).current_query).toBe(question);
		expect(result.priorExchangeIncluded).toBe(false);
	});

	test("rejects absent or changing context before or after the POST", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		f.setNamespace("");
		await expect(conversation.ask(f.context, "Question")).rejects.toThrow("active context");
		expect(f.calls).toHaveLength(0);
		f.setNamespace("example-lab");
		f.client.postJsonOnce = async (path, body) => {
			f.calls.push({ path, body });
			f.setGeneration(2);
			return { status: 200, body: { generic_response: { summary: "stale" } } };
		};
		await expect(conversation.ask(f.context, "Question")).rejects.toThrow("changed");
		f.setNamespace("example-lab");
		f.client.postJsonOnce = async (path, body) => {
			f.calls.push({ path, body });
			f.setNamespace("");
			return { status: 200, body: { generic_response: { summary: "stale" } } };
		};
		await expect(conversation.ask(f.context, "Question")).rejects.toThrow("changed");
		expect(conversation.lastResult).toBeNull();
	});

	test("accepts more than 1024 characters without truncation and rejects blank input", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await expect(conversation.ask(f.context, " ")).rejects.toThrow("question");
		const question = "x".repeat(2048);
		await conversation.ask(f.context, question);
		expect((f.calls[0]!.body as { current_query: string }).current_query).toBe(question);
	});

	test("recognizes semantic errors in HTTP 200 and redacts structured detail", async () => {
		const f = fixture();
		f.setResponse({
			query_id: "query-2",
			generic_response: { summary: "No matching request", is_error: true },
			debug: { authorization: "APIToken private-value", password: "private-value" },
		});
		const result = await new AIAssistantConversation().ask(f.context, "Explain request unknown");
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.detail)).not.toContain("private-value");
		expect(formatAIAssistantResult(result)).toContain("No matching request");
	});

	test("hides old detail after a context change and clears state on a new xcsh session", async () => {
		const f = fixture();
		const owner = {
			id: "session-one",
			getSessionId() {
				return this.id;
			},
		};
		const conversation = getAIAssistantConversation(owner);
		await conversation.ask(f.context, "Question");
		expect(conversation.lastResult).not.toBeNull();
		f.setNamespace("example-other-lab");
		conversation.syncContext(f.context.getStatus());
		expect(conversation.lastResult).toBeNull();
		await conversation.ask(f.context, "Question in other lab");
		owner.id = "session-two";
		expect(getAIAssistantConversation(owner).lastResult).toBeNull();
	});

	test("an edit of the active profile clears prior exchange even when its name and namespace stay the same", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Before edit");
		f.setRevision(2);
		await conversation.ask(f.context, "After edit");
		expect((f.calls[1]!.body as { current_query: string }).current_query).toBe("After edit");
	});

	test("renders dashboard filters and keeps suggested actions as answer data", async () => {
		const f = fixture();
		f.setResponse({
			query_id: "query-3",
			gen_dashboard_filter: {
				summary: "<p>Filtered blocked requests.</p>",
				links: [{ url: "https://lab.example.test/dashboard?api_key=private-value" }],
				actions: [{ title: "Inspect this policy" }],
			},
		});
		const result = await new AIAssistantConversation().ask(f.context, "Show blocked requests");
		expect(result.answer).toContain("Filtered blocked requests.");
		expect(formatAIAssistantResult(result)).toContain("Links:");
		expect(formatAIAssistantResult(result)).toContain("Inspect this policy");
		expect(JSON.stringify(result.detail)).not.toContain("private-value");
	});

	test("reports cancellation and timeout without replaying a POST", async () => {
		const f = fixture();
		let attempts = 0;
		f.client.postJsonOnce = async () => {
			attempts++;
			throw new DOMException("", "TimeoutError");
		};
		await expect(new AIAssistantConversation().ask(f.context, "Question")).rejects.toThrow("timed out");
		expect(attempts).toBe(1);
		const controller = new AbortController();
		controller.abort();
		await expect(new AIAssistantConversation().ask(f.context, "Question", controller.signal)).rejects.toThrow(
			"cancelled",
		);
		expect(attempts).toBe(1);
	});

	test("recognizes a list response that says the requested site cannot be found", async () => {
		const f = fixture();
		f.setResponse({
			query_id: "query-4",
			list_response: {
				summary: "<p>Sorry, I'm unable to perform this analysis. I was unable to find the site resources.</p>",
			},
		});
		const result = await new AIAssistantConversation().ask(f.context, "Analyze a lab site");
		expect(result.isError).toBe(true);
		expect(result.answer).toContain("unable to find the site resources");
	});
});
