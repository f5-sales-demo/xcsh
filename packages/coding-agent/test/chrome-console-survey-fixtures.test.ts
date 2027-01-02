import { expect, test } from "bun:test";
import {
	confirmProtectedDomainIdentityBoundary,
	prepareSurveyFixtures,
	qualifyCdnPerformanceFixture,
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

test("qualifies a CDN Performance fixture using a scoped collection followed by a verified named read", async () => {
	const calls: [string, string | undefined][] = [];
	const client = {
		async readCdnDistributionInventory(namespace: string, _signal: AbortSignal, name?: string) {
			calls.push([namespace, name]);
			return name
				? {
						status: 200,
						body: { metadata: { namespace, name }, system_metadata: { tenant: scope.tenantId }, spec: {} },
					}
				: { status: 200, body: { items: [{ namespace, name: "distribution" }] } };
		},
	};
	expect(await qualifyCdnPerformanceFixture(client, scope, new AbortController().signal)).toEqual({
		fixture: { namespace: scope.namespace, name: "distribution" },
	});
	expect(calls).toEqual([
		[scope.namespace, undefined],
		[scope.namespace, "distribution"],
	]);
});

test.each([
	[{ status: 200, body: { items: [] } }, "fixture-unavailable"],
	[{ status: 200, body: { items: [], has_more: true } }, "inconclusive"],
	[{ status: 200, body: { items: [{ namespace: "foreign", name: "distribution" }] } }, "inconclusive"],
	[{ status: 200, body: { items: [], tenant: "foreign" } }, "inconclusive"],
	[{ status: 403, body: null }, "access-denied"],
	[{ status: 429, body: null, retryAfter: "600" }, "rate-limited"],
] as const)(
	"records missing CDN fixtures only after a complete authorized inventory (%j)",
	async (response, outcome) => {
		const client = {
			async readCdnDistributionInventory(_namespace: string, _signal: AbortSignal, name?: string) {
				expect(name).toBeUndefined();
				return response;
			},
		};
		const started = Date.now();
		const qualified = await qualifyCdnPerformanceFixture(client, scope, new AbortController().signal);
		expect(qualified).toMatchObject({ result: { outcome } });
		if ("result" in qualified && outcome === "rate-limited")
			expect(qualified.result.retryAt).toBeGreaterThanOrEqual(started + 600_000);
	},
);

test.each(["direct", "managed_support"] as const)(
	"requires two complete Protected Domain lists with blank identities (%s)",
	async mode => {
		const subject = { tenant: "sample", tenantId: "sample-id", namespace: "survey-fixture" };
		const signal = new AbortController().signal;
		const emptyIdentity = { tenant: "", namespace: "", name: "" };
		const body = { items: [emptyIdentity, emptyIdentity], errors: [] };
		let calls: string[] = [];
		const run = (responses: { status: number; body: unknown; retryAfter?: string }[]) =>
			confirmProtectedDomainIdentityBoundary(
				{
					async readConsoleInventory(route, namespace) {
						expect(route).toBe("route-7422bb67ebf4e317b8c1");
						calls.push(namespace);
						const response = responses.shift();
						if (!response) throw new Error("Unexpected inventory request.");
						return response;
					},
				},
				mode,
				subject,
				signal,
			);
		const reply = { status: 200, body };
		expect(await run([reply, reply])).toEqual({ outcome: "policy-blocked", initialRows: 2, replayRows: 2 });
		expect(calls).toEqual([subject.namespace, subject.namespace]);

		for (const rejected of [
			{ ...body, items: [{ ...emptyIdentity, name: "still-named" }] },
			{ ...body, items: [{ ...emptyIdentity, tenant: "different-tenant" }] },
			{ ...body, items: [{ ...emptyIdentity, metadata: { name: "present" } }] },
			{ ...body, next_page_token: "next" },
			{ ...body, next: "next" },
			{ ...body, namespace: "different-namespace" },
			{ ...body, items: [{ ...emptyIdentity, system_metadata: { name: "present" } }] },
		]) {
			calls = [];
			expect(await run([{ status: 200, body: rejected }])).toBeUndefined();
			expect(calls).toEqual([subject.namespace]);
		}

		const empty = { status: 200, body: { items: [] } };
		expect(await run([empty, empty])).toEqual({ outcome: "fixture-unavailable", initialRows: 0, replayRows: 0 });
		expect(await run([reply, { status: 403, body: null }])).toEqual({ outcome: "access-denied" });
		expect(await run([reply, { status: 200, body: { items: [emptyIdentity] } }])).toBeUndefined();
		expect(await run([reply, { status: 429, body: null, retryAfter: "2" }])).toMatchObject({
			outcome: "rate-limited",
			retryAt: expect.any(Number),
		});
	},
);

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

test.each(["direct", "managed_support"] as const)(
	"qualifies Container Registries without treating inherited shared rows as local fixtures (%s)",
	async mode => {
		const { client } = fixture();
		const signal = new AbortController().signal;
		const shared = { name: "inherited", namespace: "shared", tenant: scope.tenantId };
		const requested = { name: "local", namespace: scope.namespace, tenant: scope.tenantId };
		const reads: string[] = [];
		async function qualify(body: object, namespace = scope.namespace) {
			return qualifySurveyFixture(
				{
					...client,
					readConsoleInventory: async () => ({ status: 200, body }),
					readConsoleInventoryObject: async (_id, selected, name) => {
						reads.push([selected, name].join(":"));
						return {
							path: `/api/config/namespaces/${selected}/container_registrys/${name}`,
							status: 200,
							body: { metadata: { namespace: selected, name }, spec: {} },
						};
					},
				},
				"container_registry",
				mode,
				{ ...scope, namespace },
				signal,
			);
		}
		expect(await qualify({ items: [shared], total_count: 1 })).toEqual({ outcome: "empty" });
		expect(await qualify({ items: [shared], has_more: true })).toEqual({ outcome: "list-unverified" });
		expect(await qualify({ items: [{ ...shared, tenant: "other-tenant" }] })).toEqual({ outcome: "list-unverified" });
		expect(await qualify({ items: [{ ...shared, tenant: undefined }] })).toEqual({ outcome: "list-unverified" });
		expect(await qualify({ items: [{ ...shared, namespace: "other" }] })).toEqual({ outcome: "list-unverified" });
		expect(reads).toEqual([]);
		expect(await qualify({ items: [shared, requested] })).toEqual({
			outcome: "verified",
			fixture: { namespace: scope.namespace, name: requested.name },
		});
		expect(await qualify({ items: [shared] }, "shared")).toEqual({
			outcome: "verified",
			fixture: { namespace: "shared", name: shared.name },
		});
		expect(reads).toEqual(["scope:local", "shared:inherited"]);
	},
);
