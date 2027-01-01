import { expect, test } from "bun:test";
import {
	prepareSurveyFixtures,
	qualifySurveyFixture,
	SurveyFixtureRateLimited,
} from "../src/services/chrome-console/survey-fixtures";
import { SurveyCatalog } from "../src/services/chrome-console/survey-queue";
import { inventoryObjectPath } from "../src/services/console-inventory";

const catalogue = new SurveyCatalog({
	routes: [
		{
			template: "/web/workspaces/fixture/namespaces/{ns}/items/{name}",
			labels: [],
			kinds: ["http_loadbalancer"],
			object_view: true,
		},
	],
	controls: [],
});
const scope = { tenant: "example", tenantId: "immutable-tenant", namespace: "scope" };

function fixture(listStatus = 200, namedNamespace = scope.namespace, hasItem = true) {
	const reads: { namespace: string; name?: string }[] = [];
	const client = {
		readConsoleInventory: async () => {
			throw new Error("Unexpected collection");
		},
		readConsoleInventoryObject: async () => {
			throw new Error("Unexpected named reader");
		},
		readHttpLoadBalancerInventory: async (namespace: string, options: { name?: string }) => {
			reads.push({ namespace, name: options.name });
			return options.name
				? { status: 200, body: { metadata: { namespace: namedNamespace, name: options.name }, spec: {} } }
				: { status: listStatus, body: { items: hasItem ? [{ name: "existing", namespace }] : [] } };
		},
	};
	return { client, reads };
}

test.each(["direct", "managed_support"] as const)(
	"qualifies an existing fixture with the exact named read (%s)",
	async mode => {
		const { client, reads } = fixture();
		const result = await prepareSurveyFixtures(client, catalogue, mode, scope, {}, new AbortController().signal);
		expect(result).toEqual({
			fixtures: { "scope:http_loadbalancer": { name: "existing", namespace: "scope" } },
			outcomes: { verified: 1 },
		});
		expect(reads).toEqual([
			{ namespace: "scope", name: undefined },
			{ namespace: "scope", name: "existing" },
		]);
	},
);

test.each([
	[403, scope.namespace, true, "access-denied"],
	[200, scope.namespace, false, "empty"],
	[200, "foreign", true, "subject-unconfirmed"],
] as const)("does not bind an unverified subject (%s, %s, %s)", async (code, namespace, item, outcome) => {
	const { client } = fixture(code, namespace, item);
	const result = await prepareSurveyFixtures(client, catalogue, "direct", scope, {}, new AbortController().signal);
	expect(result).toEqual({ fixtures: {}, outcomes: { [outcome]: 1 } });
});

test("a documented collection shares its named GET mapping with the inventory client", async () => {
	const healthChecks = new SurveyCatalog({
		routes: [
			{
				template:
					"/web/workspaces/fixture/namespaces/{ns}/health_checks(overlay:object-editor;mode=view;name={name};namespace={ns};objectType=healthcheck)",
				labels: [],
				kinds: ["healthcheck"],
				object_view: true,
			},
		],
		controls: [],
	});
	const namedPaths: string[] = [];
	const client = {
		readConsoleInventory: async (_route: string, namespace: string) => ({
			status: 200,
			body: { items: [{ name: "existing", namespace }] },
		}),
		readConsoleInventoryObject: async (route: string, namespace: string, name: string) => {
			const path = inventoryObjectPath(route, namespace, "direct", name);
			if (!path) throw new Error("The fixture's documented reader is unavailable.");
			namedPaths.push(path);
			return { path, status: 200, body: { metadata: { namespace, name }, spec: {} } };
		},
		readHttpLoadBalancerInventory: async () => {
			throw new Error("Unexpected load balancer reader");
		},
	};
	const result = await prepareSurveyFixtures(client, healthChecks, "direct", scope, {}, new AbortController().signal);
	expect(namedPaths).toEqual(["/api/config/namespaces/scope/healthchecks/existing"]);
	expect(result.fixtures).toEqual({ "scope:healthcheck": { namespace: "scope", name: "existing" } });
});

test("only a complete inventory establishes an empty fixture", async () => {
	const { client } = fixture();
	const signal = new AbortController().signal;
	const cases = [
		[{ status: 200, body: { items: [] } }, "empty"],
		[{ status: 200, body: { items: [], has_more: true } }, "list-unverified"],
		[{ status: 200, body: { items: [{ name: "existing", namespace: "other" }] } }, "list-unverified"],
		[{ status: 403, body: null }, "access-denied"],
	] as const;
	for (const [response, outcome] of cases) {
		expect(
			await qualifySurveyFixture(
				{ ...client, readHttpLoadBalancerInventory: async () => response },
				"http_loadbalancer",
				"managed_support",
				scope,
				signal,
			),
		).toEqual({ outcome });
	}
	await expect(
		qualifySurveyFixture(
			{ ...client, readHttpLoadBalancerInventory: async () => ({ status: 429, body: null, retryAfter: "50" }) },
			"http_loadbalancer",
			"direct",
			scope,
			signal,
		),
	).rejects.toBeInstanceOf(SurveyFixtureRateLimited);
});
