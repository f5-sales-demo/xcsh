import { expect, test } from "bun:test";
import { admitAIAssistantQuestion } from "../../src/services/ai-assistant-admission";

test("requires arguments and rejects delegated out-of-scope requests", () => {
	expect(admitAIAssistantQuestion("Ask the F5 XC AI Assistant: Show blocked POST requests")).toMatchObject({
		kind: "clarify",
	});
	expect(admitAIAssistantQuestion("Ask the F5 XC AI Assistant: delete load balancer example-lb")).toMatchObject({
		kind: "clarify",
	});
	expect(
		admitAIAssistantQuestion("Ask the F5 XC AI Assistant: How do I investigate HTTP request logs?"),
	).toMatchObject({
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
	expect(
		admitAIAssistantQuestion("How do I investigate HTTP request logs?", { explicit: true, attachments: true }),
	).toMatchObject({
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
		"Ask the F5 XC AI Assistant: Show blocked requests for load balancer example-lb or example-other-lb in the last hour.",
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

test("ordinary XC reads reach the primary agent without secondary Assistant delegation", () => {
	for (const prompt of [
		"show me the load balancer configurations",
		"Describe load balancer example-lb and its listener and WAF settings.",
		"List the WAF policies in this namespace.",
		"Look up MCN site example-site and show its posture.",
		"Show blocked requests for load balancer example-lb in the last hour.",
		"Explain security event 00000000-0000-4000-8000-000000000001.",
		"Why was that request blocked?",
	]) {
		expect(admitAIAssistantQuestion(prompt).kind).toBe("other");
	}
	expect(
		admitAIAssistantQuestion(
			"Find a blocked security event on a WAF-protected HTTPS load balancer and ask the AI Assistant why it was blocked.",
		).kind,
	).toBe("live");
});

test("requires delegation for a follow-up even if its wording refers to an earlier answer", () => {
	expect(admitAIAssistantQuestion("Why was it blocked?")).toEqual({ kind: "other" });
	expect(admitAIAssistantQuestion("Ask the AI Assistant why it was blocked.")).toMatchObject({
		kind: "ask",
		question: "why it was blocked.",
		family: "follow-up",
	});
	expect(admitAIAssistantQuestion("Ask the AI Assistant: Why was that request blocked?")).toMatchObject({
		kind: "ask",
		family: "follow-up",
		referenceFamily: "explanation",
	});
});

test("admits only affirmative direct requests or a delegated clause in an XC task", () => {
	const example = "Find a blocked WAF request and ask the AI Assistant why it was blocked.";
	for (const prompt of [
		`"${example}"`,
		`Find the WAF request in the log entry "${example}"`,
		`Find the WAF request in the log entry “${example}”`,
		`Find the WAF request in the log entry '${example}'`,
		`Find the WAF request in the log entry \`${example}\``,
		`Here is a transcript:\nUser: ${example}\nAssistant: Checking.`,
		`User: ${example}`,
		`Ask the AI Assistant why it was blocked.\nAssistant: Checking.`,
		`Explain the example: ${example}`,
		"Find a blocked WAF request and don't ask the AI Assistant why it was blocked.",
		"Do not find a blocked WAF request and ask the AI Assistant why it was blocked.",
		"Ask the AI Assistant why it was blocked, but do not send the question.",
		"Ask the AI Assistant why it was blocked, but don't send it.",
		"Find a blocked WAF request without using the AI Assistant, and ask the AI Assistant why it was blocked.",
	]) {
		expect(admitAIAssistantQuestion(prompt)).toEqual({ kind: "other" });
	}
	expect(admitAIAssistantQuestion(example)).toEqual({ kind: "live", question: example });
	expect(
		admitAIAssistantQuestion(
			"Ask the AI Assistant: How do I investigate XC request logs without using this dashboard?",
		),
	).toMatchObject({ kind: "ask", family: "guidance" });
});
