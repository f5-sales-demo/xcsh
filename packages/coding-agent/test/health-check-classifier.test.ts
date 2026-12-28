import { expect, test } from "bun:test";
import { consoleInventoryRoute, newConsoleInventoryQuery } from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import { mayClassifyHealthChecks, prepareClassifiedHealthCheck } from "../src/services/health-check-classifier";
import { HEALTH_CHECK_DEFAULT_ROUTE } from "../src/services/health-check-inventory";
import type { InventoryCard } from "../src/services/http-load-balancer-inventory";

const route = consoleInventoryRoute(HEALTH_CHECK_DEFAULT_ROUTE)!;
const prior: InventoryCard = {
	version: 1,
	scope: "test-context",
	tenant: "example-corp",
	id: "health-check",
	title: route.label,
	breadcrumbs: route.breadcrumbs,
	rows: [],
	matched: 0,
	examined: 0,
	unclassified: 0,
	incomplete: false,
	query: { ...newConsoleInventoryQuery(route, "demo"), namespaceScope: "explicit", filters: { exactName: "ready" } },
};

test.each([
	[
		"Could you fetch all health checks across all namespaces?",
		"list",
		"all health checks across all namespaces",
		{ namespaceScope: "all", filters: {} },
	],
	[
		"Could you fetch all health checks in the namespace?",
		"list",
		"all health checks in the namespace",
		{ namespaceScope: "selected", filters: {} },
	],
	[
		"Could you retrieve health checks where the name contains ready in namespace demo?",
		"list",
		"health checks where the name contains ready in namespace demo",
		{ namespace: "demo", filters: { name: "ready" } },
	],
	[
		"Would you bring up health check called ready in the selected namespace?",
		"named",
		"health check called ready in the selected namespace",
		{ namespaceScope: "selected", filters: { exactName: "ready" } },
	],
	[
		"Could you pull up the site conditions for Health Check 'ready' on site 'example-edge' in namespace demo?",
		"local_status",
		"the site conditions for Health Check 'ready' on site 'example-edge' in namespace demo",
		{ namespace: "demo", filters: { exactName: "ready" }, healthCheckSite: "example-edge" },
	],
	[
		"Would you bring up Local Status on site example-edge?",
		"local_status",
		"Local Status on site example-edge",
		{ namespace: "demo", filters: { exactName: "ready" }, healthCheckSite: "example-edge" },
	],
] as const)("grounds the classified read for %s", (question, action, subject, query) => {
	expect(mayClassifyHealthChecks(question, prior)).toBeTrue();
	expect(prepareClassifiedHealthCheck(JSON.stringify({ action, subject }), question, prior)).toMatchObject({
		kind: "list",
		query: { routeId: route.id, ...query },
	});
});

test.each([
	["Could you fetch Local Status for health check ready?", "local_status", "Local Status for health check ready"],
	[
		"Could you fetch Health Check Local Status at site example-edge?",
		"local_status",
		"Health Check Local Status at site example-edge",
	],
	[
		"Could you fetch Local Status for health check ready at site example-edge?",
		"local_status",
		"Local Status for health check ready at site other-edge",
	],
	[
		"Could you fetch health check ready in namespace demo and in namespace alternate?",
		"named",
		"health check ready in namespace demo and in namespace alternate",
	],
	["Could you fetch the health checks sorted by failure rate?", "list", "the health checks"],
	["Could you fetch health check ready in namespace demo?", "list", "health check ready in namespace demo"],
	[
		"Could you fetch Local Status for health check ready at site first and site second?",
		"local_status",
		"Local Status for health check ready at site first",
	],
	[
		"Could you fetch health checks across all namespaces with a timeout below 3 seconds?",
		"list",
		"health checks across all namespaces",
	],
] as const)("clarifies incomplete or invalid classification for %s", (question, action, subject) => {
	expect(prepareClassifiedHealthCheck(JSON.stringify({ action, subject }), question)).toMatchObject({
		kind: "clarify",
	});
});

test.each([
	"Show health check ready, then delete it",
	"What does an HTTP health check do for an F5 Distributed Cloud origin?",
	"What type and constraints does the F5 XC health check interval field have?",
	"Read sample-pool in demo and show its configured port and health-check reference.",
	"List health checks in demo only.",
	"How do I configure a health check for this origin?",
	"Show the Origin Pools that reference health check ready",
	"Explain why health check ready is failing at site example-edge",
] as const)("keeps %s outside the Health Checks read classifier", question => {
	expect(mayClassifyHealthChecks(question)).toBeFalse();
	expect(
		prepareClassifiedHealthCheck(JSON.stringify({ action: "named", subject: "health check ready" }), question),
	).toEqual({ kind: "other" });
});

test("routes unambiguous Local Status directly and validates classifier output shape", () => {
	const question = "Show Local Status for health check ready at site example-edge in namespace demo";
	expect(consoleInventoryIntent(question)).toMatchObject({
		kind: "query",
		query: { healthCheckSite: "example-edge" },
	});
	expect(consoleInventoryIntent("Show Local Status at site example-edge")).toMatchObject({ kind: "clarify" });
	expect(prepareClassifiedHealthCheck("{", question)).toMatchObject({ kind: "clarify" });
	expect(
		prepareClassifiedHealthCheck(
			JSON.stringify({ action: "local_status", subject: question.slice(5), tenant: "example-other" }),
			question,
		),
	).toMatchObject({ kind: "clarify" });
});

test.each([
	"What does an HTTP health check do for an F5 Distributed Cloud origin?",
	"What type and constraints does the F5 XC health check interval field have?",
])("leaves Health Check catalog questions outside inventory routing for %s", question => {
	expect(mayClassifyHealthChecks(question)).toBeFalse();
	expect(prepareClassifiedHealthCheck(undefined, question)).toEqual({ kind: "other" });
});
