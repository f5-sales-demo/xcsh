import { expect, test } from "bun:test";
import { admitAIAssistantQuestion } from "../../src/services/ai-assistant-admission";

test("requires arguments and rejects delegated out-of-scope requests", () => {
	expect(admitAIAssistantQuestion("Show blocked POST requests")).toMatchObject({ kind: "clarify" });
	expect(admitAIAssistantQuestion("Ask the F5 XC AI Assistant: delete load balancer example-lb")).toMatchObject({
		kind: "clarify",
	});
	expect(admitAIAssistantQuestion("How do I investigate HTTP request logs?")).toMatchObject({
		kind: "ask",
		family: "guidance",
	});
});

import prompts from "../fixtures/ai-assistant-prompts.json";

for (const { name, steps } of prompts) {
	test(`prompt matrix admission: ${name}`, () => {
		for (const step of steps) {
			if (step.route === "details" || step.route === "reset") continue;
			const explicit = step.prompt.startsWith("/ai-assistant ");
			const result = admitAIAssistantQuestion(explicit ? step.prompt.slice("/ai-assistant ".length) : step.prompt, {
				explicit,
			});
			expect<string>(result.kind).toBe(step.route);
			if (result.kind === "ask" && step.request) {
				expect(step.request.current_query.endsWith(result.question)).toBe(true);
			}
		}
	});
}

test("separates an explicitly delegated question from a comparison without sending its evidence target", () => {
	expect(
		admitAIAssistantQuestion(
			"Ask the F5 XC AI Assistant: How do I investigate HTTP request logs? Then read the runbook and compare results.",
		),
	).toMatchObject({ kind: "clarify" });
	expect(
		admitAIAssistantQuestion(
			"Ask the F5 XC AI Assistant: How do I investigate HTTP request logs? And then compare the answer with the supplied runbook.",
		),
	).toMatchObject({
		kind: "ask",
		question: "How do I investigate HTTP request logs?",
		synthesis: "compare the answer with the supplied runbook.",
	});
	expect(admitAIAssistantQuestion("How do I investigate HTTP request logs?", { attachments: true })).toMatchObject({
		kind: "clarify",
	});
});

test("does not turn coding and mixed mutation prompts into live queries", () => {
	const filter = "show blocked requests for load balancer example-lb in the last hour";
	for (const question of [
		`Write TypeScript code to ${filter}.`,
		`Generate a curl command to ${filter}.`,
		`Please ${filter} and then disable WAAP.`,
	]) {
		expect(admitAIAssistantQuestion(question).kind).toBe("other");
		expect(admitAIAssistantQuestion(`Ask the F5 XC AI Assistant: ${question}`).kind).toBe("clarify");
	}
});

test("clarifies a resource expressed as alternatives", () => {
	const result = admitAIAssistantQuestion(
		"Show blocked requests for load balancer example-lb or example-other-lb in the last hour.",
	);
	expect(result).toMatchObject({ kind: "clarify", message: "Which single load balancer should the filter use?" });
});

test("preserves local API catalog admission for XC resource limits", () => {
	const prompt = "What is the F5 XC HTTP-LB route limit?";
	expect(admitAIAssistantQuestion(prompt).kind).toBe("other");
	expect(admitAIAssistantQuestion(`Ask the F5 XC AI Assistant: ${prompt}`).kind).toBe("clarify");
});

test("preserves creator-filtered XC inventory on the existing API path", () => {
	for (const question of [
		"Show me my load balancers. I am person@example.com. Only HTTP.",
		"Which HTTP load balancers did I create?",
		"Find WAF policies owned by person@example.com.",
	]) {
		expect(admitAIAssistantQuestion(question).kind).toBe("other");
	}
});

test("explicit xcsh_api requests stay with the selected tool", () => {
	expect(admitAIAssistantQuestion("Use the built-in xcsh_api tool. Show the latest three security events.")).toEqual({
		kind: "other",
	});
});
