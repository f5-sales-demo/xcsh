import { expect, test } from "bun:test";
import {
	type HttpTransport,
	parseManifests,
	ResourceClient,
	runResourceOperation,
} from "@f5-sales-demo/pi-resource-management";
import { kindResolver } from "../src/specification";
import {
	CreateQuotaPreflight,
	QUOTA_LIMITS_PATH,
	QUOTA_USAGE_PATH,
	quotaHeadroom,
	quotaKindForCreatePath,
	readTenantQuotas,
} from "../src/tenant-quotas";

const origin = "https://fixture.example.invalid";
const healthchecks = "/api/config/namespaces/fixture/healthchecks";
const usage = (current: unknown, maximum: unknown) => ({
	objects: { healthcheck: { usage: { current }, limit: { maximum } } },
	resources: {},
	apis: {},
});

function fixture({
	body = usage(1, 2),
	limits = {},
	quotaStatus = 200,
	existing = false,
	createStatus = 201,
}: {
	body?: Record<string, unknown>;
	limits?: Record<string, unknown>;
	quotaStatus?: number | "offline";
	existing?: boolean;
	createStatus?: number;
} = {}) {
	const calls: string[] = [];
	const transport: HttpTransport = {
		async request(request) {
			const path = new URL(request.url).pathname;
			calls.push(`${request.method} ${path}`);
			if (path === QUOTA_USAGE_PATH) {
				if (quotaStatus === "offline") throw new Error("transport failure");
				return { httpStatus: quotaStatus, body };
			}
			if (path === QUOTA_LIMITS_PATH) return { httpStatus: 200, body: limits };
			if (request.method === "GET")
				return existing
					? {
							httpStatus: 200,
							body: {
								metadata: { name: "one", namespace: "fixture" },
								spec: {
									interval: 10,
									timeout: 3,
									healthy_threshold: 3,
									unhealthy_threshold: 3,
									http_health_check: { path: "/old" },
								},
							},
						}
					: { httpStatus: 404 };
			return request.method === "POST"
				? { httpStatus: createStatus, body: { message: "service response" } }
				: { httpStatus: 200 };
		},
	};
	const client = new ResourceClient({
		apiUrl: origin,
		apiToken: "synthetic",
		namespace: "fixture",
		transport: new CreateQuotaPreflight(origin, transport).wrap(transport),
	});
	return { calls, transport, client };
}
const lookup = `GET ${QUOTA_USAGE_PATH}`;
const post = `POST ${healthchecks}`;
const manifest = (name: string) =>
	parseManifests(
		[
			{
				kind: "healthcheck",
				metadata: { name, namespace: "fixture" },
				spec: {
					interval: 10,
					timeout: 3,
					healthy_threshold: 3,
					unhealthy_threshold: 3,
					http_health_check: { path: "/" },
				},
			},
		],
		"fixture.json",
	)[0]!;
const healthcheck = () => kindResolver.resolveKind("healthcheck");

test("matches documented creates while excluding item, action and telemetry paths", () => {
	expect(quotaKindForCreatePath(healthchecks)).toBe("healthcheck");
	expect(quotaKindForCreatePath("/api/web/namespaces")).toBe("namespace");
	expect(quotaKindForCreatePath(`${healthchecks}/name`)).toBeUndefined();
	expect(quotaKindForCreatePath("/api/data/namespaces/fixture/app_security/events")).toBeUndefined();
});

test("reads current maps once and keeps object, fractional resource and API data distinct", async () => {
	const { calls, transport } = fixture({
		body: {
			...usage(4, 9),
			quota_usage: { healthcheck: { usage: { number: 999 }, limit: { maximum: 1 } } },
			resources: { compute: { usage: { current: 1.25 }, limit: { maximum: 3.75 } } },
			apis: { search: { api_limit: { rate: 4, burst: 12, unit: "per-second" } } },
		},
	});
	const evidence = await readTenantQuotas(origin, transport);
	expect(calls).toEqual([lookup]);
	expect(evidence.missingCategories).toEqual([]);
	expect(quotaHeadroom(evidence.rows.objects.get("healthcheck"))).toBe(5);
	expect(evidence.rows.resources.get("compute")).toMatchObject({ used: 1.25, maximum: 3.75 });
	expect(quotaHeadroom(evidence.rows.resources.get("compute"))).toBeUndefined();
	expect(evidence.rows.apis.get("search")).toMatchObject({ rate: 4, burst: 12, unit: "per-second" });
});

test("uses legacy maps only when absent and suppresses conflicting or malformed arithmetic", async () => {
	const { transport } = fixture({
		body: {
			objects: null,
			quota_usage: { healthcheck: { usage: { number: 1 }, limit: { maximum: 2 } } },
			float_quota_usage: {
				disagree: { usage: { current: 2, number: 3 }, limit: { maximum: 8 } },
				old: { usage: { number: 1.5 }, limit: { maximum: 8 } },
			},
			api_limits: { legacy: { rate: 4, burst: 6, unit: "per-second" } },
		},
	});
	const { rows, missingCategories } = await readTenantQuotas(origin, transport);
	expect(missingCategories).toEqual(["objects"]);
	expect(rows.objects.size).toBe(0);
	expect(rows.resources.get("disagree")?.used).toBeNull();
	expect(rows.resources.get("old")?.used).toBe(1.5);
	expect(rows.apis.get("legacy")).toMatchObject({ rate: 4, burst: 6 });
});

test("gets extra configured evidence for a missing maximum and preserves explicit conflicts", async () => {
	const fallback = fixture({ body: usage(3, undefined), limits: usage(undefined, 7) });
	const result = await readTenantQuotas(origin, fallback.transport, { key: "healthcheck", category: "objects" });
	expect(fallback.calls).toEqual([lookup, `GET ${QUOTA_LIMITS_PATH}`]);
	expect(quotaHeadroom(result.rows.objects.get("healthcheck"))).toBe(4);

	const conflict = fixture({ body: usage(3, 6), limits: usage(undefined, 7) });
	const explicit = await readTenantQuotas(origin, conflict.transport, { key: "healthcheck", verifyLimits: true });
	expect(conflict.calls).toEqual(fallback.calls);
	expect(explicit.rows.objects.get("healthcheck")?.maximum).toBeNull();
	expect(quotaHeadroom(explicit.rows.objects.get("healthcheck"))).toBeUndefined();
});

test("reports usage text and fills blank metadata only when limits are already read", async () => {
	const { calls, transport } = fixture({
		body: {
			objects: {
				healthcheck: {
					description: " \u001b[31mUsage description\u001b[0m\u202e\u0007\n with detail ",
					display_name: "   ",
					usage: { current: 0 },
				},
			},
			resources: { compute: { description: false, usage: { current: null } } },
			apis: { search: { display_name: "Search", api_limit: { rate: 2.5 } } },
		},
		limits: {
			objects: {
				healthcheck: { description: "Configured description", display_name: "Health Check", limit: { maximum: 7 } },
			},
			resources: { compute: { description: "Compute capacity", limit: { maximum: 3.75 } } },
			apis: {
				search: { description: "Search window", display_name: "Configured Search", api_limit: { rate: 2.5 } },
			},
		},
	});

	const usageOnly = await readTenantQuotas(origin, transport);
	expect(calls).toEqual([lookup]);
	expect(usageOnly.rows.objects.get("healthcheck")).toMatchObject({
		description: "Usage description with detail",
		used: 0,
	});
	expect(usageOnly.rows.objects.get("healthcheck")?.displayName).toBeUndefined();
	expect(usageOnly.rows.resources.get("compute")?.description).toBeUndefined();

	calls.length = 0;
	const fallback = await readTenantQuotas(origin, transport, { key: "healthcheck", category: "objects" });
	expect(calls).toEqual([lookup, `GET ${QUOTA_LIMITS_PATH}`]);
	expect(fallback.rows.objects.get("healthcheck")).toMatchObject({
		description: "Usage description with detail",
		displayName: "Health Check",
		used: 0,
		maximum: 7,
	});

	calls.length = 0;
	const comparison = await readTenantQuotas(origin, transport, { verifyLimits: true });
	expect(calls).toEqual([lookup, `GET ${QUOTA_LIMITS_PATH}`]);
	expect(comparison.rows.objects.get("healthcheck")).toMatchObject({
		description: "Usage description with detail",
		displayName: "Health Check",
	});
	expect(comparison.rows.resources.get("compute")).toMatchObject({ description: "Compute capacity", used: null });
	expect(comparison.rows.apis.get("search")).toMatchObject({ description: "Search window", displayName: "Search" });
});

test.each([
	[0, 0, false],
	[2, 2, false],
	[3, 2, false],
	[1, 2, true],
	[2, -1, true],
	[2, -2, true],
	[1.5, 2, true],
	["1", 2, true],
	[undefined, 0, true],
	[2, undefined, true],
])("create with used %p and maximum %p sends POST = %p", async (used, maximum, allowed) => {
	const { calls, client } = fixture({ body: usage(used, maximum) });
	const result = await client.create(manifest("one"), healthcheck());
	expect(calls).toEqual(allowed ? [lookup, post] : [lookup]);
	expect(result.status).toBe(allowed ? "created" : "error");
	if (!allowed && result.status === "error") expect(result.error.message).toContain("remaining 0 · requested 1");
});

test.each([403, 429, 503, "offline"] as const)("continues quietly when quota evidence is %p", async quotaStatus => {
	const { calls, client } = fixture({ quotaStatus });
	expect((await client.create(manifest("one"), healthcheck())).status).toBe("created");
	expect(calls).toEqual([lookup, post]);
});

test("applies and consumes one allowance across a batch with a lagging quota counter", async () => {
	const { calls, client } = fixture();
	const result = await runResourceOperation({
		operation: "apply",
		kindResolver,
		client,
		defaultNamespace: "fixture",
		inputs: ["one", "two"].map((name, index) => ({ sourcePath: "fixture.json", index, manifest: manifest(name) })),
	});
	expect(result.results.map(item => item.status)).toEqual(["created", "error"]);
	expect(calls).toEqual([`GET ${healthchecks}/one`, lookup, post, `GET ${healthchecks}/two`]);
});

test("preserves the allowance when a create fails and surfaces the service error once", async () => {
	const { calls, client } = fixture({ createStatus: 409 });
	for (const name of ["one", "two"]) {
		const result = await client.create(manifest(name), healthcheck());
		expect(result).toMatchObject({ status: "error", error: { message: "service response" } });
	}
	expect(calls).toEqual([lookup, post, post]);
});

test("skips quota checks for unmapped creates, updates, reads, deletes and client dry runs", async () => {
	const { calls, client } = fixture({ body: usage(0, 0), existing: true });
	const resolved = healthcheck();
	await client.create(manifest("one"), { ...resolved, paths: { ...resolved.paths, create: "/api/config/unmapped" } });
	await client.create(manifest("one"), resolved, undefined, "client");
	await client.apply(manifest("one"), resolved, undefined, "client");
	await client.apply(manifest("one"), resolved);
	await client.get(resolved, "one");
	await client.delete("healthcheck", "one", resolved);
	expect(calls).toEqual([
		"POST /api/config/unmapped",
		`GET ${healthchecks}/one`,
		`GET ${healthchecks}/one`,
		`PUT ${healthchecks}/one`,
		`GET ${healthchecks}/one`,
		`DELETE ${healthchecks}/one`,
	]);
});

test.each([
	[6, 0, "conflict"],
	[0, 6, "conflict"],
	[6, undefined, "unverified"],
	[undefined, 6, "unverified"],
	[6, 6, "agrees"],
] as const)("verifies usage maximum %p against configured maximum %p", async (reported, configured, outcome) => {
	const { transport, calls } = fixture({ body: usage(0, reported), limits: usage(undefined, configured) });
	const result = await readTenantQuotas(origin, transport, {
		key: "healthcheck",
		category: "objects",
		verifyLimits: true,
	});
	expect(calls).toEqual([lookup, `GET ${QUOTA_LIMITS_PATH}`]);
	const row = result.rows.objects.get("healthcheck");
	expect(row?.comparison).toMatchObject({ outcome, usageMaximum: reported, configuredMaximum: configured });
	expect(quotaHeadroom(row)).toBe(outcome === "agrees" ? 6 : undefined);
});
