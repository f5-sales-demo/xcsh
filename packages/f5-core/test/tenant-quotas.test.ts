import { expect, test } from "bun:test";
import {
	formatResourceOperationReport,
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
	createBody = {},
	readbackStatus = 200,
	concurrent = false,
	assertCurrent,
}: {
	body?: Record<string, unknown>;
	limits?: Record<string, unknown>;
	quotaStatus?: number | "offline";
	existing?: boolean;
	createStatus?: number;
	createBody?: Record<string, unknown>;
	readbackStatus?: number;
	concurrent?: boolean;
	assertCurrent?: () => void;
} = {}) {
	const calls: string[] = [];
	const resources = new Map<string, Record<string, unknown>>();
	const deleted = new Set<string>();
	let wrote = false;
	const transport: HttpTransport = {
		async request(request) {
			const path = new URL(request.url).pathname;
			calls.push(`${request.method} ${path}`);
			if (path === QUOTA_USAGE_PATH) {
				if (quotaStatus === "offline") throw new Error("transport failure");
				return { httpStatus: quotaStatus, body };
			}
			if (path === QUOTA_LIMITS_PATH) return { httpStatus: 200, body: limits };
			if (request.method === "GET") {
				const name = path.split("/").at(-1)!;
				if (wrote && readbackStatus !== 200) return { httpStatus: readbackStatus };
				const current =
					resources.get(name) ??
					(existing && name === "one" && !deleted.has(name)
						? { metadata: { name, namespace: "fixture" }, spec: { http_health_check: { path: "/old" } } }
						: undefined);
				return current ? { httpStatus: 200, body: current } : { httpStatus: 404 };
			}
			if (request.method === "PUT" || request.method === "DELETE") {
				const name = path.split("/").at(-1)!;
				if (request.method === "PUT") resources.set(name, request.body!);
				else {
					resources.delete(name);
					deleted.add(name);
				}
				return { httpStatus: 200 };
			}
			wrote = true;
			if ((createStatus >= 200 && createStatus < 300) || concurrent) {
				const metadata = request.body?.metadata as { name: string };
				resources.set(metadata.name, request.body!);
			}
			return { httpStatus: createStatus, body: createBody };
		},
	};
	const quota = new CreateQuotaPreflight(origin, transport);
	const client = new ResourceClient({
		apiUrl: origin,
		apiToken: "synthetic",
		namespace: "fixture",
		transport,
		createQuota: quota,
		assertCurrent,
	});
	return { calls, transport, client, quota };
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
		displayNameSource: "limits",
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
	expect(comparison.rows.apis.get("search")).toMatchObject({
		description: "Search window",
		displayName: "Search",
		displayNameSource: "usage",
	});
});

test("a shared limits read fills metadata on captured sibling counters without changing their figures", async () => {
	const { calls, transport } = fixture({
		body: {
			objects: {
				healthcheck: { usage: { current: 0 } },
				origin_pool: { usage: { current: 3 }, limit: { maximum: 5 } },
			},
			apis: { search: { usage: { current: 0.5 }, api_limit: { rate: 2.5, burst: 3, unit: "per-second" } } },
		},
		limits: {
			objects: {
				healthcheck: { limit: { maximum: 7 } },
				origin_pool: { display_name: "Origin Pools", description: "Origin pool allowance", limit: { maximum: 6 } },
				namespace: { display_name: "Namespaces", limit: { maximum: 8 } },
			},
		},
	});
	const result = await readTenantQuotas(origin, transport, { keys: ["healthcheck", "origin_pool"] });
	expect(calls).toEqual([lookup, `GET ${QUOTA_LIMITS_PATH}`]);
	expect(result.rows.objects.get("origin_pool")).toMatchObject({
		displayName: "Origin Pools",
		displayNameSource: "limits",
		description: "Origin pool allowance",
		maximum: 5,
	});
	expect(quotaHeadroom(result.rows.objects.get("origin_pool"))).toBe(2);
	expect(result.rows.objects.has("namespace")).toBe(false);
	expect(result.rows.apis.get("search")).toMatchObject({ used: 0.5, rate: 2.5, burst: 3, unit: "per-second" });
});

const named = (name: string) => `GET ${healthchecks}/${name}`;

test.each([
	[0, 0, "blocked", undefined],
	[2, 2, "blocked", undefined],
	[3, 2, "blocked", undefined],
	[1, 2, "created", 0],
	[1, 3, "created", 1],
	[1, 4, "created", undefined],
	[2, -1, "created", undefined],
	[2, -2, "created", undefined],
	[1.5, 2, "created", undefined],
	["1", 2, "created", undefined],
	[undefined, 0, "created", undefined],
	[2, undefined, "created", undefined],
] as const)("create with used %p and maximum %p returns %p", async (used, maximum, outcome, remaining) => {
	const { calls, client } = fixture({ body: usage(used, maximum) });
	const result = await client.create(manifest("one"), healthcheck());
	expect(calls).toEqual([
		named("one"),
		lookup,
		...(maximum === undefined ? [`GET ${QUOTA_LIMITS_PATH}`] : []),
		...(outcome === "created" ? [post, named("one")] : []),
	]);
	expect(result.createOutcome?.outcome).toBe(outcome);
	expect(result.status).toBe(outcome === "created" ? "created" : "error");
	if (outcome === "blocked") expect(result.createOutcome?.message).toContain("remaining 0");
	if (remaining === undefined) expect(result.createOutcome?.warnings).toBeUndefined();
	else
		expect(result.createOutcome?.warnings).toEqual([
			expect.stringContaining(`observed usage ${used} · limit ${maximum} · projected remaining ${remaining}`),
		]);
});

test.each([403, 429, 503, "offline"] as const)("continues quietly when quota evidence is %p", async quotaStatus => {
	const { calls, client } = fixture({ quotaStatus });
	const result = await client.create(manifest("one"), healthcheck());
	expect(result.status).toBe("created");
	expect(result.createOutcome?.warnings).toBeUndefined();
	expect(calls).toEqual([named("one"), lookup, post, named("one")]);
});

test("a mixed create batch checks existing names first and reports allowance against its snapshot", async () => {
	const { calls, client, quota } = fixture({ existing: true, body: usage(3, undefined), limits: usage(undefined, 4) });
	const result = await runResourceOperation({
		operation: "create",
		kindResolver,
		client,
		defaultNamespace: "fixture",
		inputs: ["one", "two", "three"].map((name, index) => ({
			sourcePath: "fixture.json",
			index,
			manifest: manifest(name),
		})),
	});
	expect(result.success).toBe(false);
	expect(result.results.map(item => item.status)).toEqual(["unchanged", "created", "error"]);
	expect(calls).toEqual([
		named("one"),
		named("two"),
		lookup,
		`GET ${QUOTA_LIMITS_PATH}`,
		post,
		named("two"),
		named("three"),
	]);
	expect(formatResourceOperationReport(result)).toContain("projected remaining 0");
	expect(formatResourceOperationReport(result)).toContain("already exists");
	expect(result.results.map(item => item.createOutcome?.outcome)).toEqual(["duplicate", "created", "blocked"]);
	quota.reset();
	await client.create(manifest("three"), healthcheck());
	expect(calls.filter(call => call === lookup)).toHaveLength(2);
});

test("a duplicate at full quota completes without consulting quota", async () => {
	const { calls, client } = fixture({ existing: true, body: usage(5, 5) });
	const result = await client.create(manifest("one"), healthcheck());
	expect(result).toMatchObject({ status: "unchanged", createOutcome: { outcome: "duplicate", attempted: false } });
	expect(calls).toEqual([named("one")]);
});

test("a raced duplicate needs a named read after conflict", async () => {
	const { calls, client } = fixture({ createStatus: 409, concurrent: true });
	expect(await client.create(manifest("one"), healthcheck())).toMatchObject({
		status: "unchanged",
		createOutcome: { outcome: "duplicate", attempted: true, status: 409 },
	});
	expect(calls).toEqual([named("one"), lookup, post, named("one")]);
});

test.each([
	[409, {}, "conflict"],
	[429, { code: 8, message: "rate limit exceeded" }, "rate-limit"],
	[429, { code: 8, message: "object quota exhausted" }, "quota"],
	[403, {}, "permission"],
	[422, {}, "validation"],
] as const)("classifies create rejection %p with %p as %p", async (createStatus, createBody, reason) => {
	const { calls, client } = fixture({ createStatus, createBody });
	for (const name of ["one", "two"]) {
		const result = await client.create(manifest(name), healthcheck());
		expect(result).toMatchObject({
			status: "error",
			createOutcome: { outcome: "rejected", reason, attempted: true },
		});
	}
	expect(calls.filter(call => call === lookup)).toHaveLength(1);
	expect(calls.filter(call => call === post)).toHaveLength(2);
	expect(calls).toEqual([
		named("one"),
		lookup,
		post,
		...(reason === "conflict" ? [named("one")] : []),
		named("two"),
		post,
		...(reason === "conflict" ? [named("two")] : []),
	]);
});

test("an accepted write with inconclusive readback refreshes the next quota decision", async () => {
	const { calls, client, quota } = fixture({ readbackStatus: 403 });
	const result = await client.create(manifest("one"), healthcheck());
	expect(result).toMatchObject({
		status: "error",
		createOutcome: {
			outcome: "unverified",
			message: expect.stringContaining("Inspect the named resource before retrying."),
		},
	});
	expect(result.createOutcome?.warnings).toBeUndefined();
	await quota.check(healthchecks);
	expect(calls).toEqual([named("one"), lookup, post, named("one"), lookup]);
});

test("a scope change during quota lookup prevents dispatch", async () => {
	const { calls, client } = fixture({
		assertCurrent: () => {
			if (calls.includes(lookup)) throw new Error("scope changed");
		},
	});
	expect(await client.create(manifest("one"), healthcheck())).toMatchObject({
		status: "error",
		createOutcome: { outcome: "blocked", reason: "scope" },
	});
	expect(calls).toEqual([named("one"), lookup]);
});

test("apply updates, reads, deletes and client dry runs send no quota reads", async () => {
	const { calls, client } = fixture({ body: usage(0, 0), existing: true });
	const resolved = healthcheck();
	await client.create(manifest("one"), resolved, undefined, "client");
	await client.apply(manifest("one"), resolved, undefined, "client");
	expect((await client.apply(manifest("one"), resolved)).status).toBe("updated");
	await client.get(resolved, "one");
	expect((await client.delete("healthcheck", "one", resolved)).status).toBe("deleted");
	expect(calls).toEqual([
		named("one"),
		named("one"),
		`PUT ${healthchecks}/one`,
		named("one"),
		named("one"),
		named("one"),
		`DELETE ${healthchecks}/one`,
		named("one"),
	]);
});

test("apply creates a missing object using its initial named read", async () => {
	const { calls, client } = fixture();
	expect((await client.apply(manifest("one"), healthcheck())).status).toBe("created");
	expect(calls).toEqual([named("one"), lookup, post, named("one")]);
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
