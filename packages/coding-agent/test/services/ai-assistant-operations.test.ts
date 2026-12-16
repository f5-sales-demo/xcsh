import { describe, expect, test } from "bun:test";
import { admitAIAssistantQuestion } from "../../src/services/ai-assistant-admission";
import { prepareAIAssistantOperation, runAIAssistantOperation } from "../../src/services/ai-assistant-operations";
import matrix from "../fixtures/ai-assistant-live-prompts.json";

const now = Date.parse("2026-01-02T00:00:00Z");
const requestId = "00000000-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const scope = { tenant: "example-tenant", namespace: "example-lab" };
const loadBalancer = {
	metadata: { name: "example-lb", namespace: scope.namespace },
	spec: { https_auto_cert: {}, app_firewall: { name: "example-waf" } },
};
const event = {
	namespace: scope.namespace,
	vh_name: "ves-io-http-loadbalancer-example-lb",
	req_id: requestId,
	time: "2026-01-01T23:00:00Z",
	action: "block",
	sec_event_type: "waf_sec_event",
	app_firewall_name: "example-waf",
	signatures: [{ id: 123, name: "Fixture signature" }],
};
const example = "Find an HTTPS load balancer in this namespace with WAF applied and explain a blocked security event.";
const plan = JSON.stringify({ operation: "blocked-example", names: [] });

describe("AI Assistant live training conversations", () => {
	const inputs: Record<string, string> = {
		lb: "example-lb",
		namespace: "example-lab",
		otherLb: "example-other-lb",
		waf: "example-waf",
		site: "example-site",
		event: requestId,
		start: "2026-01-01T00:00:00Z",
		end: "2026-01-02T00:00:00Z",
	};
	for (const conversation of matrix.filter(item => !item.heldOut)) {
		test(conversation.name, () => {
			for (const step of conversation.steps) {
				if (step.route === "slash") continue;
				const prompt = step.prompt.replace(/\{(\w+)\}/g, (_, key: string) => inputs[key]!);
				const eventFollowUp = "operation" in step && step.operation === "event";
				const admitted = admitAIAssistantQuestion(prompt, { followUp: eventFollowUp });
				const expected = eventFollowUp ? "ask" : step.route === "ordinary" ? "other" : step.route;
				expect<string>(admitted.kind).toBe(expected);
			}
		});
	}
});

describe("AI Assistant live operations", () => {
	test("admits compound discovery and preserves the direct event and coding routes", () => {
		expect(admitAIAssistantQuestion(example, { explicit: true }).kind).toBe("live");
		expect(admitAIAssistantQuestion(`Explain security event ${requestId}.`, { explicit: true }).kind).toBe("ask");
		expect(admitAIAssistantQuestion("Write TypeScript to list HTTPS load balancers.").kind).toBe("other");
	});

	test("rejects invented names, unsupported operations and out-of-scope requests", () => {
		expect(() =>
			prepareAIAssistantOperation(example, '{"operation":"blocked-example","names":["invented-lb"]}', scope, now),
		).toThrow("unverified");
		expect(() => prepareAIAssistantOperation(example, '{"operation":"delete","names":[]}', scope, now)).toThrow(
			"read-only",
		);
		expect(() =>
			prepareAIAssistantOperation(example.replace("this namespace", "namespace another-lab"), plan, scope, now),
		).toThrow("active namespace");
	});

	test("selects the newest verified scoped block with a stable request-ID tie-break", async () => {
		const operation = prepareAIAssistantOperation(example, plan, scope, now);
		const calls: string[] = [];
		const result = await runAIAssistantOperation(operation, {
			...scope,
			checkScope() {},
			async choose() {
				throw new Error("An example does not require a choice");
			},
			async read(path, body) {
				calls.push(path);
				if (body) {
					expect(body).toMatchObject({
						namespace: scope.namespace,
						start_time: "2026-01-01T00:00:00.000Z",
						end_time: "2026-01-02T00:00:00.000Z",
						sort: "DESCENDING",
						query: '{vh_name="ves-io-http-loadbalancer-example-lb",action="block"}',
					});
					return {
						events: [
							JSON.stringify({ ...event, req_id: otherId }),
							JSON.stringify(event),
							JSON.stringify({ ...event, req_id: otherId, namespace: "other" }),
							JSON.stringify({ ...event, req_id: otherId, action: "allow", time: "2026-01-01T23:59:00Z" }),
						],
					};
				}
				return path.endsWith("/example-lb") ? loadBalancer : { items: [loadBalancer.metadata] };
			},
		});
		expect(calls).toEqual([
			"/api/config/namespaces/example-lab/http_loadbalancers",
			"/api/config/namespaces/example-lab/http_loadbalancers/example-lb",
			"/api/data/namespaces/example-lab/app_security/events",
		]);
		expect(result.question?.question).toContain(requestId);
		expect(result.question?.question).not.toContain(otherId);
		expect(result.evidence).toContain("WAF");
		expect(result.evidence).toContain("Fixture signature");
	});

	test("honors explicit UTC intervals and refuses reversed ranges", () => {
		const requested = `${example} From 2026-01-01T01:20:00Z to 2026-01-01T03:40:00Z.`;
		expect(prepareAIAssistantOperation(requested, plan, scope, now).window).toEqual({
			start: "2026-01-01T01:20:00.000Z",
			end: "2026-01-01T03:40:00.000Z",
		});
		expect(() => prepareAIAssistantOperation(`${example} From 2026-01-02 to 2026-01-01.`, plan, scope, now)).toThrow(
			"time window",
		);
	});

	test("rechecks scope after a choice between independently verified configurations", async () => {
		const other = {
			metadata: { name: "example-other", namespace: scope.namespace },
			spec: { http: {} },
		};
		const operation = prepareAIAssistantOperation(
			"Inspect load balancer example-lb or example-other.",
			'{"operation":"load-balancer","names":["example-lb","example-other"]}',
			scope,
			now,
		);
		const calls: string[] = [];
		let current = true;
		await expect(
			runAIAssistantOperation(operation, {
				...scope,
				checkScope() {
					if (!current) throw new Error("scope changed");
				},
				async choose(_question, options) {
					expect(options).toEqual([
						{ label: "example-lb", description: "HTTPS (automatic certificate) · WAF example-waf" },
						{ label: "example-other", description: "HTTP · No WAF policy reference" },
					]);
					current = false;
					return "example-other";
				},
				async read(path) {
					calls.push(path);
					if (path.endsWith("/example-lb")) return loadBalancer;
					if (path.endsWith("/example-other")) return other;
					return { items: [loadBalancer.metadata, other.metadata] };
				},
			}),
		).rejects.toThrow("scope changed");
		expect(calls).toHaveLength(3);
	});

	test("an expired verified event returns a recovery with no Assistant query", async () => {
		const operation = prepareAIAssistantOperation(
			"What happened to that event?",
			'{"operation":"event","names":[]}',
			scope,
			now,
			{
				resource: "http_loadbalancers",
				names: [],
				event: {
					id: requestId,
					window: { start: "2026-01-01T00:00:00.000Z", end: "2026-01-02T00:00:00.000Z" },
				},
			},
		);
		const result = await runAIAssistantOperation(operation, {
			...scope,
			checkScope() {},
			async choose() {
				throw new Error("Unexpected choice");
			},
			async read(_path, body) {
				expect(body?.query).toBe(`{req_id="${requestId}"}`);
				return { events: [] };
			},
		});
		expect(result.question).toBeUndefined();
		expect(result.evidence).toContain("previously verified event is no longer available");
	});
});

test("an explicitly delegated configuration read returns API evidence without a generic help query", async () => {
	const operation = prepareAIAssistantOperation(
		"Inspect the configuration of load balancer example-lb.",
		'{"operation":"load-balancer","names":["example-lb"]}',
		scope,
		now,
	);
	const result = await runAIAssistantOperation(operation, {
		...scope,
		checkScope() {},
		async choose() {
			throw new Error("Unexpected choice");
		},
		async read(path) {
			return path.endsWith("/example-lb") ? loadBalancer : { items: [loadBalancer.metadata] };
		},
	});
	expect(result.evidence).toContain("example-lb · HTTPS (automatic certificate)");
	expect(result.question).toBeUndefined();
	expect(result.reference?.names).toEqual(["example-lb"]);
});
