import { describe, expect, test } from "bun:test";
import {
	AIAssistantConversation,
	formatAIAssistantResult,
	getAIAssistantConversation,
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

describe("F5 XC AI Assistant conversation", () => {
	test("sends the exact question to the active namespace and renders useful content", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		const result = await conversation.ask(f.context, "How do I inspect HTTP request logs?");
		expect(f.calls).toEqual([
			{
				path: "/api/gen-ai/namespaces/example-lab/query",
				body: { current_query: "How do I inspect HTTP request logs?", namespace: "example-lab" },
			},
		]);
		expect(result.answer).toContain("Check the request log.");
		expect(formatAIAssistantResult(result)).toContain("query-1");
		expect(formatAIAssistantResult(result)).toContain("Why was it blocked?");
	});

	test("includes one bounded prior exchange and clears it on context change or reset", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "Show blocked requests for load balancer example-lb in the past hour");
		const followUp = await conversation.ask(f.context, "Why was it blocked?");
		expect((f.calls[1]!.body as { current_query: string }).current_query).toContain(
			"Show blocked requests for load balancer example-lb in the past hour",
		);
		expect((f.calls[1]!.body as { current_query: string }).current_query).toContain("Why was it blocked?");
		expect(followUp.priorExchangeIncluded).toBe(true);
		f.setNamespace("example-other-lab");
		await conversation.ask(f.context, "How do I investigate HTTP request logs?");
		expect(f.calls[2]).toEqual({
			path: "/api/gen-ai/namespaces/example-other-lab/query",
			body: { current_query: "How do I investigate HTTP request logs?", namespace: "example-other-lab" },
		});
		conversation.reset();
		await conversation.ask(f.context, "How do I investigate HTTP request logs?");
		expect((f.calls[3]!.body as { current_query: string }).current_query).toBe(
			"How do I investigate HTTP request logs?",
		);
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
			"Show blocked requests for load balancer other-lb in namespace example-lab in the last day.",
		]) {
			const result = await conversation.ask(f.context, question);
			expect((f.calls.at(-1)!.body as { current_query: string }).current_query).toBe(question);
			expect(result.priorExchangeIncluded).toBe(false);
		}
	});

	test("turns a natural-language assistant request into an exact standalone question", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(
			f.context,
			"Show blocked requests for load balancer example-lb in namespace example-lab in the past hour.",
		);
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
		await conversation.ask(
			f.context,
			"Show blocked requests for load balancer example-lb in namespace example-lab in the past hour.",
		);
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
		await expect(conversation.ask(f.context, "How do I investigate HTTP request logs?")).rejects.toThrow(
			"active context",
		);
		expect(f.calls).toHaveLength(0);
		f.setNamespace("example-lab");
		f.client.postJsonOnce = async (path, body) => {
			f.calls.push({ path, body });
			f.setGeneration(2);
			return { status: 200, body: { generic_response: { summary: "stale" } } };
		};
		await expect(conversation.ask(f.context, "How do I investigate HTTP request logs?")).rejects.toThrow("changed");
		f.setNamespace("example-lab");
		f.client.postJsonOnce = async (path, body) => {
			f.calls.push({ path, body });
			f.setNamespace("");
			return { status: 200, body: { generic_response: { summary: "stale" } } };
		};
		await expect(conversation.ask(f.context, "How do I investigate HTTP request logs?")).rejects.toThrow("changed");
		expect(conversation.lastResult).toBeNull();
	});

	test("accepts more than 1024 characters without truncation and rejects blank input", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await expect(conversation.ask(f.context, " ")).rejects.toThrow("question");
		const prefix = "How do I investigate HTTP request logs? ";
		const question = prefix + "x".repeat(2048 - prefix.length);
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
		const result = await new AIAssistantConversation().ask(
			f.context,
			"Explain request 00000000-0000-4000-8000-000000000001",
		);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result)).not.toContain("private-value");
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
		await conversation.ask(f.context, "How do I investigate HTTP request logs?");
		expect(conversation.lastResult).not.toBeNull();
		f.setNamespace("example-other-lab");
		conversation.syncContext(f.context.getStatus());
		expect(conversation.lastResult).toBeNull();
		await conversation.ask(f.context, "How do I investigate HTTP request logs?");
		owner.id = "session-two";
		expect(getAIAssistantConversation(owner).lastResult).toBeNull();
	});

	test("an edit of the active profile clears prior exchange even when its name and namespace stay the same", async () => {
		const f = fixture();
		const conversation = new AIAssistantConversation();
		await conversation.ask(f.context, "How do I investigate HTTP request logs?");
		f.setRevision(2);
		await conversation.ask(f.context, "How do I read request logs?");
		expect((f.calls[1]!.body as { current_query: string }).current_query).toBe("How do I read request logs?");
	});

	test("renders dashboard filters and keeps suggested actions as answer data", async () => {
		const f = fixture();
		f.setResponse({
			query_id: "query-3",
			gen_dashboard_filter: {
				summary: "<p>Filtered blocked requests.</p>",
				links: [{ url: "https://lab.example.test/dashboard?region=example" }],
				actions: [{ title: "Inspect this policy" }],
			},
		});
		const result = await new AIAssistantConversation().ask(
			f.context,
			"Show blocked requests for load balancer example-lb in the past hour",
		);
		expect(result.answer).toContain("Filtered blocked requests.");
		expect(formatAIAssistantResult(result)).toContain("Links:");
		expect(formatAIAssistantResult(result)).toContain("Inspect this policy");
		expect(JSON.stringify(result)).not.toContain("private-value");
	});

	test("reports cancellation and timeout without replaying a POST", async () => {
		const f = fixture();
		let attempts = 0;
		f.client.postJsonOnce = async () => {
			attempts++;
			throw new DOMException("", "TimeoutError");
		};
		await expect(
			new AIAssistantConversation().ask(f.context, "How do I investigate HTTP request logs?"),
		).rejects.toThrow("timed out");
		expect(attempts).toBe(1);
		const controller = new AbortController();
		controller.abort();
		await expect(
			new AIAssistantConversation().ask(f.context, "How do I investigate HTTP request logs?", controller.signal),
		).rejects.toThrow("cancelled");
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
		const result = await new AIAssistantConversation().ask(f.context, "Analyze MCN site example-site");
		expect(result.isError).toBe(true);
		expect(result.answer).toContain("unable to find the site resources");
	});
});

const question = "How do I investigate HTTP request logs?";
const encoder = new TextEncoder();
function padToBytes(prefix: string, bytes: number, fill: string): string {
	const remaining = bytes - encoder.encode(prefix).length;
	const width = encoder.encode(fill).length;
	return prefix + fill.repeat(Math.floor(remaining / width)) + "x".repeat(remaining % width);
}

for (const [name, fill] of [
	["ASCII", "x"],
	["multibyte", "é"],
	["multiline", "x\n"],
] as const) {
	for (const bytes of [2047, 2048, 2049]) {
		test(`${name} standalone and assembled follow-up budgets at ${bytes} bytes`, async () => {
			const f = fixture();
			const conversation = new AIAssistantConversation();
			const standalone = padToBytes(`${question} `, bytes, fill);
			// The admission layer trims incidental outer whitespace.
			const submitted = standalone.endsWith("\n") ? `${standalone.slice(0, -1)}x` : standalone;
			if (bytes === 2049) {
				await expect(conversation.ask(f.context, submitted)).rejects.toThrow("2048-byte");
				expect(f.calls).toHaveLength(0);
			} else {
				await conversation.ask(f.context, submitted);
				expect(f.calls[0]?.body).toEqual({ current_query: submitted, namespace: "example-lab" });
			}
			f.calls.length = 0;
			const first = await conversation.ask(f.context, question);
			const envelope = `Previous question: ${question}\nPrevious answer excerpt: ${first.answer}\nCurrent question: `;
			const referential = padToBytes("What does that answer mean? ", bytes - encoder.encode(envelope).length, fill);
			const followUp = referential.endsWith("\n") ? `${referential.slice(0, -1)}x` : referential;
			if (bytes === 2049) {
				await expect(conversation.ask(f.context, followUp)).rejects.toThrow("shorter standalone question");
				expect(f.calls).toHaveLength(1);
			} else {
				await conversation.ask(f.context, followUp);
				expect(f.calls[1]?.body).toEqual({ current_query: envelope + followUp, namespace: "example-lab" });
			}
		});
	}
}

test("a failed query or unrelated turn ends carryover", async () => {
	const f = fixture();
	const conversation = new AIAssistantConversation();
	await conversation.ask(f.context, question);
	conversation.endCarryover();
	await expect(conversation.ask(f.context, "What does that answer mean?")).rejects.toThrow("follow-up refer");
	await conversation.ask(f.context, question);
	f.setResponse({ generic_response: { summary: "No result", is_error: true } });
	await conversation.ask(f.context, question);
	await expect(conversation.ask(f.context, "What does that answer mean?")).rejects.toThrow("follow-up refer");
	expect(f.calls).toHaveLength(3);
});

test("HTTP 200 with unknown fields, credential-like text or unsafe links yields only bounded readable fields", async () => {
	const f = fixture();
	const conversation = new AIAssistantConversation();
	f.setResponse({ unexpected: { summary: "raw field" } });
	const unsupported = await conversation.ask(f.context, question);
	expect(unsupported.isError).toBe(true);
	expect(unsupported.answer).not.toContain("raw field");
	f.setResponse({
		query_id: "id-1",
		generic_response: {
			summary: "<p>One readable answer.</p><script>alert(1)</script>",
			text: "One readable answer.",
			explanation: "Bearer fixture-credential &#27;[0;31m",
			links: [
				{ url: "//protocol-relative.test" },
				{ url: "javascript:alert(1)" },
				{ url: "https://example.test/?token=fixture-credential" },
			],
		},
		follow_up_queries: ["What next?", "What next?"],
	});
	const result = await conversation.ask(f.context, question);
	expect(result.answer.match(/One readable answer\./g)).toHaveLength(1);
	expect(result.answer).not.toMatch(/fixture-credential|alert\(1\)|\x1b/);
	expect(result.links).toEqual([]);
	expect(result.followUps).toEqual(["What next?"]);
});

test("an ambiguous HTTP 200 dashboard filter ends carryover", async () => {
	const f = fixture();
	const conversation = new AIAssistantConversation();
	await conversation.ask(f.context, question);
	f.setResponse({
		gen_dashboard_filter: {
			summary: "This query is ambiguous and cannot be processed because it lacks the resource.",
		},
	});
	const result = await conversation.ask(
		f.context,
		"Show blocked POST requests for load balancer example-lb in the last hour.",
	);
	expect(result.isError).toBe(true);
	expect(formatAIAssistantResult(result)).toContain("try a more specific question");
	await expect(conversation.ask(f.context, "What does that answer mean?")).rejects.toThrow("follow-up refer");
	expect(f.calls).toHaveLength(2);
});

test("renders complete relevant Assistant output and removes the generic help screen", async () => {
	const f = fixture();
	const overview = [
		"The AI assistant provides a variety of tools for analyzing traffic logs, including:",
		"• Explaining security events",
		"• Explaining request logs",
		"• Filtering security events using natural language queries.",
		"• Security events summary for a specific load balancer.",
		"• Explain incident",
		"Explain security event\nFor an in-depth explanation of a security event, go to the Security Analytics page.",
		"Explain request log\nTo understand a request log, go to the Requests page.",
		"Security events filtering\nUsers can simplify filtering with natural language.",
	].join("\n\n");
	const longAnswer = "The recorded policy blocked the request. ".repeat(420) + "Final finding: rule example-rule.";
	f.setResponse({
		query_id: "query-5",
		explain_log: { summary: ["The request was blocked.", overview, longAnswer].join("\n\n") },
	});
	const result = await new AIAssistantConversation().ask(
		f.context,
		"Explain security event 00000000-0000-4000-8000-000000000001",
	);
	expect(result.answer).toBe("The request was blocked.\n\n" + longAnswer);
	expect(formatAIAssistantResult(result)).toContain("Final finding: rule example-rule.");
	f.setResponse({ generic_response: { summary: overview } });
	const helpOnly = await new AIAssistantConversation().ask(
		f.context,
		"Explain security event 00000000-0000-4000-8000-000000000001",
	);
	expect(helpOnly.isError).toBe(true);
	expect(helpOnly.answer).not.toContain("Security Analytics");
	const guidance = await new AIAssistantConversation().ask(f.context, question);
	expect(guidance.answer).toContain("To understand a request log");
	expect(guidance.answer).not.toContain("Security Analytics");
});
