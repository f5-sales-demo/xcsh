import { expect, test } from "bun:test";
import type { ConsoleCollection, ConsoleSearchIndex } from "../../src/internal-urls/console-link-types";
import { type ConsoleContext, consoleLinkCandidates, lookupConsole } from "../../src/internal-urls/console-links";
import { consoleNavigationQuestion, lookupConsoleNavigation } from "../../src/internal-urls/console-navigation";
import navigation from "../../src/internal-urls/console-navigation.generated.json";
import { classifiedConsoleCandidate, consoleQuestion } from "../../src/internal-urls/console-question";
import documents from "../../src/internal-urls/console-release-documents.generated.json";
import { createConsoleResolver, resolveEmbeddedConsole } from "../../src/internal-urls/console-resolve";
import metadata from "../../src/internal-urls/console-search-metadata.generated.json";
import { consoleInventoryIntent } from "../../src/services/console-inventory-intent";
import { localHttpInventoryAction } from "../../src/services/http-load-balancer-intent";

const direct: ConsoleContext = { base: "https://synthetic.console.ves.volterra.io", mode: "direct", namespace: "demo" };

test("projects every release workspace, route, resource, form, binding and workflow", async () => {
	for (const [category, id, , workspace, , , availability] of (navigation as unknown as ConsoleSearchIndex).entries) {
		const context = availability === 2 ? { ...direct, mode: "managed_support" as const } : direct;
		const lookup = lookupConsole(context, { action: "search", query: id, workspace: workspace ?? undefined });
		expect(lookup.matches.some(match => match.id === id && match.category === category)).toBe(true);
	}
	for (const [category, id] of (metadata as unknown as ConsoleSearchIndex).entries) {
		const lookup = lookupConsole(direct, { action: "search", query: id, collection: category as ConsoleCollection });
		expect(lookup.matches.find(match => match.id === id)?.facts?.collection).toBe(category as ConsoleCollection);
	}
	for (const [id, definition] of Object.entries(documents.resources)) {
		const resource = await resolveEmbeddedConsole("xcsh://console/" + id);
		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain(definition.label);
	}
	for (const [id, definition] of Object.entries(documents.workflows)) {
		const resource = await resolveEmbeddedConsole("xcsh://console/" + id);
		expect(resource.content).toContain(definition.label);
		expect(resource.content).toContain("## Steps");
	}
});

test("development replay distinguishes catalog links, facts and live reads", () => {
	expect(consoleQuestion("Show Console forms for HTTP Load Balancer")).toMatchObject({
		query: { action: "search", collection: "forms", query: "HTTP Load Balancer" },
	});
	expect(consoleQuestion("Read xcsh://console/health-check/create")).toEqual({
		uri: "xcsh://console/health-check/create",
	});
	const managed: ConsoleContext = {
		...direct,
		base: direct.base + "/managed_tenant/synthetic-child",
		mode: "managed_support",
	};
	const question = consoleQuestion(
		"Console link for Origin Pools in workspace Multi-Cloud App Connect in namespace staging",
	);
	expect(question).toMatchObject({ query: { action: "link", namespace: "staging" } });
	if (!question || !("query" in question)) throw new Error("Expected a Console query");
	expect(lookupConsole(managed, question.query).links[0]?.url).toBe(
		managed.base + "/web/workspaces/multi-cloud-app-connect/namespaces/staging/manage/load_balancers/origin_pools",
	);
	expect(consoleQuestion("Console link for Origin Pools in namespace demo in namespace staging")).toHaveProperty(
		"message",
	);
	expect(consoleInventoryIntent("List origin pools")).toHaveProperty("kind", "clarify");
	expect(
		consoleInventoryIntent("Describe origin pools in Web App & API Protection named iris in namespace demo"),
	).toMatchObject({
		kind: "detail",
		object: "iris",
		namespace: "demo",
	});
	expect(localHttpInventoryAction("Inspect HTTP load balancer iris in namespace demo", "")).toMatchObject({
		kind: "detail",
		object: "iris",
		query: { namespace: "demo" },
	});
	const shortlist = consoleLinkCandidates(direct, {
		action: "link",
		query: "upstream origin pools",
		workspace: "web-app-and-api-protection",
	});
	expect(shortlist).toHaveLength(1);
	const candidate = shortlist[0]!.id;
	expect(classifiedConsoleCandidate(JSON.stringify({ action: "link", id: candidate }), "link", shortlist)).toBe(
		candidate,
	);
	for (const output of [
		{ action: "list", id: candidate },
		{ action: "link", id: "fixture" },
		{ action: "link", id: candidate, namespace: "injected" },
	]) {
		expect(classifiedConsoleCandidate(JSON.stringify(output), "link", shortlist)).toBeUndefined();
	}
});

test("holdout replay preserves neighboring intents and legacy URI compatibility", async () => {
	for (const text of [
		"Create an HTTP load balancer in namespace demo",
		"Give me a cURL example to list HTTP load balancers",
		"Show me my newest Support case",
		"Explain the IAM API schema",
		"Compare the health checks of two origin pools",
	]) {
		expect(consoleQuestion(text)).toBeUndefined();
		expect(consoleInventoryIntent(text)).toBeUndefined();
		expect(localHttpInventoryAction(text, "demo")).toBeUndefined();
	}
	const legacy = createConsoleResolver(
		{
			version: "legacy-fixture",
			resources: { legacy: "label: Legacy fixture" },
			workflows: {},
			routes: {},
			navigation: null,
		},
		undefined,
		documents,
	);
	const result = await legacy.resolve({
		href: "xcsh://console/legacy",
		rawPathname: "/legacy",
		rawHost: "console",
	} as never);
	expect(result.content).toContain("legacy-fixture");
});

test("answers conversational click-path questions from the Console catalog without Chrome", async () => {
	const question = consoleNavigationQuestion("Where do I click to find rate limiting?");
	expect(question?.query).toBe("rate limiting");
	const answer = await lookupConsoleNavigation(direct, question!);
	expect(answer.message).toContain("Manage › Rate Limiter Policies");
	expect(answer.message).toContain("Manage › Shared Objects › Rate Limiters");
	expect(answer.message).toContain("xcsh://console/rate-limiter-policy");
	expect(answer.links.map(link => link.url)).toEqual([
		direct.base + "/web/workspaces/web-app-and-api-protection/namespaces/demo/manage/rate_limiter_policies",
		direct.base + "/web/workspaces/web-app-and-api-protection/namespaces/demo/manage/shared_objects/rate_limiters",
	]);

	const followup = consoleNavigationQuestion("What about in Multi-Cloud App Connect?", question);
	const scoped = await lookupConsoleNavigation(direct, followup!);
	expect(scoped.links).toHaveLength(2);
	expect(scoped.links.every(link => link.workspace === "multi-cloud-app-connect")).toBe(true);
	expect(scoped.message).not.toContain("Manage ›");
	expect(consoleNavigationQuestion("And in namespace staging?", followup)).toMatchObject({
		query: "rate limiting",
		namespace: "staging",
		workspace: "multi-cloud-app-connect",
	});
	expect(consoleNavigationQuestion("Can I get the link?")).toBeUndefined();

	const offline = await lookupConsoleNavigation(undefined, question!);
	expect(offline.message).toContain("Manage › Rate Limiter Policies");
	expect(offline.links).toEqual([]);
});

test.each([
	["How do I get to Origin Pools in the XC Console?", "Origin Pools"],
	["Could you point me to where I can find Health Checks?", "Health Checks"],
	["Which menu has HTTP Load Balancers?", "HTTP Load Balancers"],
	["Where's rate limiting?", "rate limiting"],
	["Where do I click to set up rate limits?", "rate limits"],
	["Where can I find rate limiting and health checks?", "rate limiting and health checks"],
	["Where do I look for Audit Logs?", "Audit Logs"],
])("recognizes %s as Console guidance", (question, query) => {
	expect(consoleNavigationQuestion(question)).toMatchObject({ query });
});

test.each([
	"What is rate limiting?",
	"Open Rate Limiter Policies in Chrome",
	"Explain rate limiting in AWS",
	"Where do I click to find rate limiting in AWS?",
	"Someone asked: “Where do I click to find rate limiting?”",
	"Where do I click to find my local settings?",
	"Where can I find origin pools in all tenants?",
])("keeps %s outside the Console guidance route", question => {
	expect(consoleNavigationQuestion(question)).toBeUndefined();
});
