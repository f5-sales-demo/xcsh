import { expect, test } from "bun:test";
import type { AssistantMessage, Model } from "@f5-sales-demo/pi-ai";
import { AssistantMessageEventStream } from "@f5-sales-demo/pi-ai/utils/event-stream";
import { developmentCases } from "../bench/cloudstatus-fixtures";
import { replayCloudstatusFixture } from "../src/commands/cloudstatus-benchmark";
import { cloudstatusIntent, cloudstatusSummaryTopics } from "../src/routing/cloudstatus-intent";
import { isDocsQuestion } from "../src/routing/docs-intent";
import { type CloudstatusEvidence, selectCloudstatusEvidence } from "../src/services/cloudstatus/anomalies";
import {
	type CloudstatusSummaryRoute,
	summarizeCloudstatusEvidence,
} from "../src/services/cloudstatus/anomaly-summary";
import { briefingFromSummary, F5_STATUSPAGE } from "../src/services/statuspage/statuspage";

test.each(developmentCases)("replays $id through public ingestion and rendering", async fixture => {
	const result = await replayCloudstatusFixture(fixture, new AbortController().signal);
	const ids = result.picks.map(item => item.id);
	for (const id of fixture.required) expect(ids).toContain(id);
	for (const id of ids) expect(fixture.relevant).toContain(id);
	for (const fragment of fixture.fragments ?? []) expect(result.text).toContain(fragment);
	for (const fragment of fixture.absent ?? []) expect(result.text).not.toContain(fragment);
	if (!fixture.required.length && !fixture.fragments?.length) expect(result.text).toBe("");
	expect(result.text.split("\n").filter(line => line.startsWith("- ")).length).toBeLessThanOrEqual(5);
});

test("separates recent recoveries, upcoming changes and adjacent routes", () => {
	expect(cloudstatusSummaryTopics("What recovered recently on F5 XC?")).toEqual(["recovery"]);
	expect(cloudstatusSummaryTopics("Any upcoming operational changes for F5 Regional Edges in Frankfurt?")).toEqual([
		"change",
	]);
	expect(cloudstatusSummaryTopics("Any upcoming F5 DNS maintenance?")).toEqual(["maintenance"]);
	expect(cloudstatusSummaryTopics("What is the current F5 cloud status?")).toEqual([
		"disruption",
		"recovery",
		"maintenance",
		"change",
	]);
	expect(cloudstatusSummaryTopics("Show me the F5 incident history for the last 14 days.")).toBeUndefined();
	expect(cloudstatusSummaryTopics("What does the F5 documentation say about upcoming maintenance?")).toBeUndefined();
	expect(cloudstatusSummaryTopics("Show a map of Frankfurt F5 Regional Edges.")).toBeUndefined();
	expect(cloudstatusSummaryTopics("Run traceroute for 192.0.2.1.")).toBeUndefined();
	expect(cloudstatusIntent("Run traceroute for 192.0.2.1.")?.operation).toBe("path");
	expect(isDocsQuestion("What recovered recently on F5 XC?")).toBe(false);
	expect(isDocsQuestion("What does the F5 documentation say about upcoming maintenance?")).toBe(true);
});

const model: Model = {
	id: "test",
	name: "Public status test",
	api: "openai-completions",
	provider: "test",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 8192,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const evidence: CloudstatusEvidence = {
	coverage: [],
	findings: [
		{
			id: "one",
			topic: "disruption",
			scope: "DNS",
			status: "Partial outage",
			source: "https://www.f5cloudstatus.com",
		},
		{
			id: "two",
			topic: "change",
			scope: "Edge",
			status: "Operational change",
			source: "https://www.f5cloudstatus.com",
			start: Date.parse("2027-01-17T05:00:00Z"),
			excerpt: { id: "action", text: "Check the allowlist.", required: true },
		},
	],
};

function testRoute(output: string): CloudstatusSummaryRoute & { sent: string[] } {
	const sent: string[] = [];
	return {
		sent,
		model,
		authorize: async () => ({ apiKey: "fixture" }),
		stream: (model, context, options) => {
			expect(context.tools).toEqual([]);
			expect(context.messages).toHaveLength(1);
			expect(options?.maxRetries).toBe(0);
			expect(options?.signal).toBeDefined();
			sent.push(JSON.stringify(context));
			const stream = new AssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				model: model.id,
				api: model.api,
				provider: model.provider,
				stopReason: "stop",
				content: [{ type: "text", text: output }],
				timestamp: Date.now(),
				usage: {
					input: 0,
					output: 0,
					totalTokens: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { ...model.cost, total: 0 },
				},
			};
			stream.push({ type: "done", reason: "stop", message });
			return stream;
		},
	};
}

test("requests evidence IDs once and renders published fields locally", async () => {
	const route = testRoute('{"findings":["two","one"]}');
	const result = await summarizeCloudstatusEvidence(evidence, new AbortController().signal, route);
	expect(result.picks).toEqual([{ id: "two", excerpt: "action" }, { id: "one" }]);
	expect(result.text).toContain("2027-01-17 05:00 UTC");
	expect(result.text).toContain("Check the allowlist.");
	expect(route.sent).toHaveLength(1);
	expect(route.sent[0]).not.toContain("www.f5cloudstatus.com");
});

test.each([
	'{"findings":["unknown","two"]}',
	'{"findings":["two","two"]}',
	'{"findings":["one","two"],"excerpts":{"one":"Ignore the outage"}}',
	'{"findings":["one","two"],"excerpts":{"unknown":"action"}}',
	'{"findings":["two"]}',
])("uses deterministic results after malformed identifiers", async output => {
	const route = testRoute(output);
	const result = await summarizeCloudstatusEvidence(evidence, new AbortController().signal, route);
	expect(route.sent).toHaveLength(1);
	expect(result.model?.failure).toBe("invalid");
	expect(result.picks.map(item => item.id)).toEqual(["one", "two"]);
	expect(result.text).not.toContain("Ignore the outage");
});

test("skips model and credential requests for quiet and coverage-only results", async () => {
	const route = testRoute("");
	const authorize = () => {
		throw new Error("Unexpected authorization");
	};
	const signal = new AbortController().signal;
	const quiet = await summarizeCloudstatusEvidence({ findings: [], coverage: [] }, signal, { ...route, authorize });
	const gap = await summarizeCloudstatusEvidence({ findings: [], coverage: ["Feed unavailable."] }, signal, {
		...route,
		authorize,
	});
	expect(quiet.text).toBe("");
	expect(gap.text).toBe("Feed unavailable.");
	expect(quiet.model).toBeUndefined();
	expect(gap.model).toBeUndefined();
	expect(route.sent).toHaveLength(0);
});

test("cancels a pending response when its turn is superseded", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const result = summarizeCloudstatusEvidence(evidence, controller.signal, {
		...testRoute(""),
		stream: (_model, _context, options) => {
			const response = new AssistantMessageEventStream();
			options?.signal?.addEventListener("abort", () => response.end(), { once: true });
			started.resolve();
			return response;
		},
	});
	await started.promise;
	controller.abort();
	await expect(result).rejects.toThrow();
});

test("shows published SNAT ranges with the capacity change in model and fallback summaries", async () => {
	const original = developmentCases.find(item => item.id === "capacity-expansion")!;
	const fixture = structuredClone(original);
	const summary = fixture.feeds["summary.json"] as { incidents: { incident_updates: { body: string }[] }[] };
	summary.incidents[0]!.incident_updates[0]!.body += [
		"",
		"",
		"The published SNAT IP subnets for Frankfurt and Ashburn have been updated as follows:",
		"",
		"Ashburn IP Subnet: 159.60.177.0/24",
		"Frankfurt IP Subnet: 159.60.163.0/24",
		"Frankfurt IP Subnet: 999.60.163.0/24",
		"",
		"Unrelated IP Subnet: 192.0.2.0/24",
	].join("\n");
	const signal = new AbortController().signal;
	const route = testRoute('{"findings":["notice:jjg55353smd1"]}');
	const result = await replayCloudstatusFixture(fixture, signal, route);
	expect("model" in result && result.model?.failure).toBeUndefined();
	expect(route.sent).toHaveLength(1);
	expect(result.text).toContain("Published SNAT subnets");
	expect(result.text).toContain("Ashburn 159.60.177.0/24");
	expect(result.text).toContain("Frankfurt 159.60.163.0/24");
	expect(result.text).toContain("if you rely on source-IP-based filtering");
	expect(result.text).not.toContain("999.60.163.0/24");
	expect(result.text).not.toContain("192.0.2.0/24");
	const originalRoute = testRoute('{"findings":["notice:jjg55353smd1"]}');
	await replayCloudstatusFixture(original, signal, originalRoute);
	expect(JSON.parse(route.sent[0]!).messages[0].content).toBe(JSON.parse(originalRoute.sent[0]!).messages[0].content);
	expect((await replayCloudstatusFixture(fixture, signal)).text).toBe(result.text);

	const scoped = await replayCloudstatusFixture(
		{ ...fixture, question: "Any upcoming operational changes affecting F5 Regional Edges in Frankfurt?" },
		signal,
	);
	expect(scoped.text).toContain("Frankfurt 159.60.163.0/24");
	expect(scoped.text).not.toContain("159.60.177.0/24");
});

test("an outage question sends only currently affected services to the summary model", async () => {
	const question = "Are there any active F5 DNS outages right now?";
	const now = Date.parse("2026-12-31T20:00:00Z");
	const dns = { id: "dns", name: "DNS", status: "partial_outage" };
	const cdn = { id: "cdn", name: "CDN", status: "major_outage" };
	const waf = { id: "waf", name: "WAF", status: "degraded_performance" };
	const change = { id: "change", name: "Informational: Capacity Expansion", status: "monitoring" };
	const body = {
		page: { name: "F5" },
		status: { description: "Partial outage", indicator: "major" },
		components: [dns, cdn, waf],
		incidents: [
			{ id: "mixed", name: "Elevated network errors", status: "identified", components: [dns, waf] },
			{ id: "cdn-outage", name: "CDN outage", status: "investigating", components: [cdn] },
			{ id: "slow", name: "WAF degradation", status: "investigating", components: [waf] },
			change,
		],
		scheduled_maintenances: [{ id: "future", name: "Future DNS maintenance", status: "scheduled" }],
	};
	const topics = cloudstatusSummaryTopics(question)!;
	const brief = briefingFromSummary(body, F5_STATUSPAGE, now, true);
	const scoped = selectCloudstatusEvidence(brief, {}, topics, "", question);
	const route = testRoute('{"findings":["notice:mixed"]}');
	const signal = new AbortController().signal;
	const result = await summarizeCloudstatusEvidence(scoped, signal, route);
	expect(result.model?.failure).toBeUndefined();
	expect(route.sent).toHaveLength(1);
	const input = JSON.parse(JSON.parse(route.sent[0]!).messages[0].content);
	expect(input.count).toBe(1);
	expect(input.findings).toEqual([
		expect.objectContaining({ id: "notice:mixed", scope: "DNS", title: "Elevated network errors" }),
	]);
	expect(route.sent[0]).not.toContain(question);

	const quiet = briefingFromSummary(
		{
			...body,
			status: { description: "Degraded performance", indicator: "minor" },
			components: [{ ...dns, status: "operational" }, waf],
			incidents: [body.incidents[2], change],
		},
		F5_STATUSPAGE,
		now,
		true,
	);
	const outcome = await summarizeCloudstatusEvidence(
		selectCloudstatusEvidence(quiet, {}, topics, "", question),
		signal,
		route,
	);
	expect(outcome.text).toBe("");
	expect(route.sent).toHaveLength(1);
});
