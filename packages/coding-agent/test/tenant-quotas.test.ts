import { expect, spyOn, test } from "bun:test";
import { QUOTA_LIMITS_PATH, QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { type ContextExecutionSnapshot, runWithContextExecution } from "../src/services/context-execution";
import { resolveTenantQuotaIntent } from "../src/services/tenant-quota-intent";
import { formatTenantQuotaSummary, quotaStatus } from "../src/services/tenant-quota-report";
import {
	admitTenantQuotaIntent,
	parseTenantQuotaArgs,
	queryTenantQuotas,
	type TenantQuotaQuery,
	updateTenantQuotaScope,
} from "../src/services/tenant-quotas";
import { BUILTIN_TOOLS, type ToolSession } from "../src/tools/index";
import { XcshTenantQuotasTool } from "../src/tools/xcsh-tenant-quotas";
import development from "./fixtures/tenant-quotas/development.json";
import heldOut from "./fixtures/tenant-quotas/held-out.json";
import responses from "./fixtures/tenant-quotas/responses.json";

function snapshot(tenant: string, namespace: string, fixture: string): ContextExecutionSnapshot {
	return {
		authority: "context",

		sensitiveKeys: ["XCSH_API_TOKEN"],
		environment:
			fixture === "unbound"
				? {}
				: {
						XCSH_API_URL: `https://${tenant}.example.invalid`,
						XCSH_API_TOKEN: "synthetic-only",
						XCSH_NAMESPACE: namespace,
					},
	};
}

type FixtureResponse = { status?: number | null; body?: Record<string, unknown> };
const fixtures: Record<string, Partial<Record<"usage" | "limits" | "inventory", FixtureResponse>>> = responses;

function mockQuotaResponse(fixture: string, path: string): Response {
	const endpoint =
		path === QUOTA_USAGE_PATH
			? "usage"
			: path === QUOTA_LIMITS_PATH
				? "limits"
				: path.endsWith("/healthchecks")
					? "inventory"
					: undefined;
	if (!endpoint) throw new Error(`Unexpected request ${path}`);
	const response = (fixtures[fixture] ?? fixtures.normal)[endpoint] ?? fixtures.normal[endpoint];
	if (response?.status === null) throw new Error("synthetic transport failure");
	return Response.json(response?.body ?? {}, { status: response?.status ?? 200 });
}

test("registers only the canonical quota tool ID", async () => {
	const tool = await BUILTIN_TOOLS.xcsh_quotas({} as ToolSession);
	expect(tool?.name).toBe("xcsh_quotas");
	expect(tool?.description).toContain("/quotas");
	expect(Object.hasOwn(BUILTIN_TOOLS, "xcsh_tenant_quotas")).toBe(false);
});

test("contains 60 unique conversations, including 12 held-out conversations", () => {
	expect(development).toHaveLength(48);
	expect(heldOut).toHaveLength(12);
	const conversations = [...development, ...heldOut];
	expect(new Set(conversations.map(row => row.id)).size).toBe(60);
	expect(conversations.every(row => row.turns.length >= 2 && row.turns.length <= 5)).toBe(true);
});

test("a plain quota report resolves locally and interpretation remains a model turn", () => {
	expect(resolveTenantQuotaIntent("give me a quota report", undefined, undefined)).toEqual({ query: {} });
	expect(
		resolveTenantQuotaIntent("Please give me a quota report!", { key: "healthcheck", count: 2 }, undefined),
	).toEqual({ query: {} });
	expect(
		resolveTenantQuotaIntent("Give me a quota report and explain the results", undefined, undefined),
	).toBeUndefined();
	expect(resolveTenantQuotaIntent("Interpret the captured quota report", undefined, undefined)).toBeUndefined();
});

test("a request to follow both telemetry sources leaves quota admission alone", () => {
	expect(
		resolveTenantQuotaIntent(
			"I need both log sources. If one breaks, keep trying and say what each managed to return. Fixture namespace poll-fixture, HTTP load balancer poll-lb. Fixture request ID req-exact.",
			undefined,
			undefined,
			"poll-fixture",
		),
	).toBeUndefined();
});

test("an origin pool's port does not turn a create request into a capacity question", () => {
	expect(
		resolveTenantQuotaIntent(
			"Make an unencrypted origin pool named acceptance-pool for backend.example.test on port 8080 in default.",
			undefined,
			undefined,
		),
	).toBeUndefined();
	expect(resolveTenantQuotaIntent("Can I create one healthcheck?", undefined, undefined)).toEqual({
		query: { key: "healthcheck", category: "objects", count: 1 },
	});
});

for (const conversation of [...development, ...heldOut]) {
	test.each([false, true])(`tenant quota conversation: ${conversation.id} (human prompt: %p)`, async usePrompt => {
		let question: string | undefined;
		const owner = { getSessionId: () => conversation.id };
		const tool = new XcshTenantQuotasTool({
			settings: { get: () => undefined },
			getSessionManager: () => owner,
			getActiveHumanQuestion: () => question,
		} as unknown as ToolSession);
		for (const turn of conversation.turns) {
			const action: {
				slash?: string;
				query?: Record<string, unknown>;
				fixture: string;
				tenant: string;
				namespace: string;
			} = turn.action;
			const calls: string[] = [];
			const fetcher = spyOn(globalThis, "fetch").mockImplementation(
				Object.assign(
					async (input: string | URL | Request, init?: RequestInit) => {
						const url = new URL(String(input));
						expect(url.hostname).toBe(`${action.tenant}.example.invalid`);
						expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken synthetic-only");
						calls.push(`${init?.method} ${url.pathname}`);
						expect(init?.method).toBe("GET");
						return mockQuotaResponse(action.fixture, url.pathname);
					},
					{ preconnect: () => {} },
				),
			);
			const bound = snapshot(action.tenant, action.namespace, action.fixture);
			try {
				const content = await runWithContextExecution(bound, async () => {
					if (action.slash !== undefined) {
						const result = await queryTenantQuotas(bound, parseTenantQuotaArgs(action.slash), owner);
						return "clarification" in result ? result.clarification : formatTenantQuotaSummary(result.report);
					}
					question = usePrompt ? turn.user : undefined;
					if (question) admitTenantQuotaIntent(bound, owner, question);
					const result = await tool.execute("fixture", (action.query ?? {}) as TenantQuotaQuery);
					if (result.details && action.query) {
						for (const field of ["key", "category", "count", "verifyLimits"] as const) {
							if (field in action.query)
								expect(result.details[field]).toBe((action.query as TenantQuotaQuery)[field]);
						}
					}
					return result.content[0]?.type === "text" ? result.content[0].text : "";
				});
				const verdict =
					usePrompt && conversation.id === "ambiguous-kind" && action.query?.key === undefined
						? "Which quota and quantity"
						: turn.verdict;
				expect(content).toContain(verdict);
				expect(content).not.toContain("synthetic-only");
				expect(calls).toEqual(turn.allowedCalls);
			} finally {
				fetcher.mockRestore();
			}
		}
	});
}

test("replays the reported counters and preserves the exact capacity decision", async () => {
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) =>
				mockQuotaResponse("reported-pressure", new URL(String(input)).pathname),
			{ preconnect: () => {} },
		),
	);
	try {
		const bound = snapshot("example-alpha", "demo", "reported-pressure");
		const overview = await queryTenantQuotas(bound, {});
		if (!("report" in overview)) throw new Error("Expected a report");
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(
			Object.fromEntries(
				[...Map.groupBy(overview.report.rows, quotaStatus)].map(([status, rows]) => [status, rows.length]),
			),
		).toEqual({
			Tight: 1,
			Available: 6,
			"No quota allocated": 3,
		});
		const evidence = formatTenantQuotaSummary(overview.report);
		expect(evidence).toContain("0 exhausted · 1 tight");
		expect(evidence).toContain("Unused allocations · 6");
		expect(evidence).toContain("No quota allocated · 3");
		expect(evidence).toContain(
			"global_log_receiver · used 3 · limit 5 · remaining 2 · Tight · 60% used · Multi-Cloud Network Connect",
		);

		const capacity = await queryTenantQuotas(bound, { key: "global_log_receiver", category: "objects", count: 3 });
		if (!("report" in capacity)) throw new Error("Expected a report");
		expect(formatTenantQuotaSummary(capacity.report)).toContain("Insufficient capacity · requested 3");
		expect(fetcher).toHaveBeenCalledTimes(2);
	} finally {
		fetcher.mockRestore();
	}
});

test("the quota tool keeps reported pressure and exact zero-allocation capacity distinct", async () => {
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => mockQuotaResponse("pressure-report", new URL(String(input)).pathname),
			{ preconnect: () => {} },
		),
	);
	try {
		const bound = snapshot("example-alpha", "demo", "pressure-report");
		const overview = await queryTenantQuotas(bound, {});
		if (!("report" in overview)) throw new Error("Expected a report");
		const evidence = formatTenantQuotaSummary(overview.report);
		expect(evidence).toContain("1 above zero limit · 2 exhausted · 2 tight");
		expect(evidence).toContain("No quota allocated · 3");
		expect(evidence).toContain("usage-missing · used unknown · limit 0 · remaining unknown · Unknown");
		expect(evidence).toContain("AWS VPC sites");
		const keys = [
			"certificate",
			"origin_pool",
			"custom-over-zero",
			"custom-exhausted",
			"global_log_receiver",
			"aws_vpc_site",
		];
		const positions = keys.map(key => evidence.indexOf(key));
		expect(positions).toEqual(positions.toSorted((a, b) => a - b));
		expect(positions.every(position => position >= 0)).toBe(true);
		const capacity = await queryTenantQuotas(bound, { key: "aws_vpc_site", category: "objects", count: 1 });
		if (!("report" in capacity)) throw new Error("Expected a report");
		expect(formatTenantQuotaSummary(capacity.report)).toContain("Insufficient capacity · requested 1");
		expect(formatTenantQuotaSummary(capacity.report)).toContain(
			"used 0 · limit 0 · remaining 0 · No quota allocated",
		);
		expect(fetcher).toHaveBeenCalledTimes(2);
	} finally {
		fetcher.mockRestore();
	}
});

test("cancellation aborts the request without retaining a follow-up", async () => {
	const owner = { getSessionId: () => "cancelled" };
	const controller = new AbortController();
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				controller.abort();
				init?.signal?.throwIfAborted();
				throw new Error("Expected cancellation");
			},
			{ preconnect: () => {} },
		),
	);
	try {
		const bound = snapshot("example-alpha", "demo", "normal");
		await expect(queryTenantQuotas(bound, { key: "healthcheck" }, owner, controller.signal)).rejects.toThrow();
		expect(await queryTenantQuotas(bound, { followUp: true }, owner)).toMatchObject({
			clarification: expect.any(String),
		});
		expect(fetcher).toHaveBeenCalledTimes(1);
	} finally {
		fetcher.mockRestore();
	}
});

test("a bare relative quantity uses the slash-command selection despite a blank model key", async () => {
	const owner = { getSessionId: () => "relative" };
	let humanQuestion = "What about three more? Check capacity only.";
	const tool = new XcshTenantQuotasTool({
		settings: { get: () => undefined },
		getSessionManager: () => owner,
		getActiveHumanQuestion: () => humanQuestion,
	} as unknown as ToolSession);
	const calls: string[] = [];
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const { hostname, pathname } = new URL(String(input));
				calls.push(`${hostname} ${init?.method} ${pathname}`);
				return mockQuotaResponse("normal", pathname);
			},
			{ preconnect: () => {} },
		),
	);
	try {
		const first = snapshot("example-alpha", "demo", "normal");
		await queryTenantQuotas(first, parseTenantQuotaArgs("healthcheck --count 1"), owner);
		const modelArgs = { key: "", category: "objects", count: 3, followUp: true, inventoryNamespace: "" } as const;
		const result = await runWithContextExecution(first, () => tool.execute("same-tenant", modelArgs));
		expect(result.details).toMatchObject({ key: "healthcheck", count: 3 });

		const changed = snapshot("example-beta", "another-app", "normal");
		const unknown = await runWithContextExecution(changed, () => tool.execute("new-tenant", modelArgs));
		expect(unknown.details).toBeUndefined();
		expect(unknown.content).toEqual([
			{ type: "text", text: "Which quota and quantity should I check in the active tenant?" },
		]);

		humanQuestion = "What about two more namespaces?";
		const explicit = await runWithContextExecution(changed, () =>
			tool.execute("explicit", { key: "namespace", count: 2 }),
		);
		expect(explicit.details).toMatchObject({ key: "namespace", count: 2 });
		expect(calls).toEqual([
			`example-alpha.example.invalid GET ${QUOTA_USAGE_PATH}`,
			`example-alpha.example.invalid GET ${QUOTA_USAGE_PATH}`,
			`example-beta.example.invalid GET ${QUOTA_USAGE_PATH}`,
		]);
	} finally {
		fetcher.mockRestore();
	}
});

test("an empty optional inventory namespace does not turn an explicit limit verification into an inventory lookup", async () => {
	const tool = new XcshTenantQuotasTool({
		settings: { get: () => undefined },
	} as unknown as ToolSession);
	const calls: string[] = [];
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => {
				const pathname = new URL(String(input)).pathname;
				calls.push(pathname);
				return mockQuotaResponse("normal", pathname);
			},
			{ preconnect: () => {} },
		),
	);
	try {
		const bound = snapshot("example-alpha", "demo", "normal");
		const result = await runWithContextExecution(bound, () =>
			tool.execute("verify", {
				key: "healthcheck",
				category: "objects",
				verifyLimits: true,
				inventoryNamespace: "",
			}),
		);
		expect(result.details).toMatchObject({ key: "healthcheck", limits: { status: 200 } });
		expect(result.details?.inventory).toBeUndefined();
		expect(calls).toEqual([QUOTA_USAGE_PATH, QUOTA_LIMITS_PATH]);
	} finally {
		fetcher.mockRestore();
	}
});

test("an implicit quota batch in a planning revision gets capacity argument guidance", async () => {
	const tool = new XcshTenantQuotasTool({
		settings: { get: () => undefined },
		getActiveHumanQuestion: () =>
			"Keep the build on Terraform and leave it at review. Include the saved plan review and docs/as-built.md after execution. Preserve the tenant, namespace, hostname, and origin TLS requirements.",
	} as unknown as ToolSession);
	const keys = [
		"namespace",
		"http_loadbalancer",
		"origin_pool",
		"healthcheck",
		"app_firewall",
		"malicious_user_mitigation",
	];
	const query = { requests: keys.map(key => ({ key })) };
	await expect(tool.execute("fixture", query)).rejects.toThrow(
		"use checks with an exact key and count per object kind",
	);
});

test("human quota intent controls arguments, clarification, comparison, and inventory", async () => {
	const owner = { getSessionId: () => "intent" };
	let question = "";
	let fixture = "normal";
	let calls: string[] = [];
	const tool = new XcshTenantQuotasTool({
		settings: { get: () => undefined },
		getSessionManager: () => owner,
		getActiveHumanQuestion: () => question,
	} as unknown as ToolSession);
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				const path = new URL(String(input)).pathname;
				calls.push(`${init?.method} ${path}`);
				return mockQuotaResponse(fixture, path);
			},
			{ preconnect: () => {} },
		),
	);
	const usage = `GET ${QUOTA_USAGE_PATH}`;
	const limits = `GET ${QUOTA_LIMITS_PATH}`;
	const inventory = "GET /api/config/namespaces/demo/healthchecks";
	const turn = async (
		prompt: string,
		model: TenantQuotaQuery,
		expectedCalls: string[],
		visible: string,
		expected?: Partial<TenantQuotaQuery>,
		tenant = "example-alpha",
		namespace = "demo",
	) => {
		question = prompt;
		calls = [];
		const result = await runWithContextExecution(snapshot(tenant, namespace, fixture), () =>
			tool.execute("fixture", model),
		);
		expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining(visible) });
		expect(calls).toEqual(expectedCalls);
		if (expected) expect(result.details).toMatchObject(expected);
		else expect(result.details).toBeUndefined();
		return result.details;
	};
	try {
		await turn("Would twenty namespaces fit?", { key: "namespace", count: 20 }, [usage], "requested 20", {
			key: "namespace",
			category: "objects",
			count: 20,
		});
		for (const model of [
			{ key: "healthcheck", followUp: true },
			{ key: "healthcheck", count: 20 },
		]) {
			const report = await turn("Give the healthcheck counter only.", model, [usage], "remaining 3", {
				key: "healthcheck",
				category: "objects",
			});
			expect(report?.count).toBeUndefined();
		}
		await turn(
			"Can I add three more?",
			{ key: "namespace", inventoryNamespace: "default" },
			[],
			"Which quota and quantity",
			undefined,
			"example-beta",
		);
		await turn(
			"Healthchecks.",
			{ key: "healthchecks", followUp: true, inventoryNamespace: "default" },
			[usage],
			"Fits · requested 3",
			{
				key: "healthcheck",
				category: "objects",
				count: 3,
			},
			"example-beta",
			"sandbox",
		);
		fixture = "paged";
		await turn(
			"How many healthchecks did the first demo inventory page show?",
			{},
			[usage, inventory],
			"2 visible on the returned page · more pages available",
			{
				key: "healthcheck",
				category: "objects",
				count: undefined,
			},
			"example-beta",
		);
		fixture = "inventory-denied";
		await turn(
			"Show the healthcheck inventory in namespace demo.",
			{},
			[usage, inventory],
			"unavailable (HTTP 403)",
			{ key: "healthcheck" },
			"example-beta",
		);
		fixture = "normal";
		await turn(
			"Verify the healthcheck maximum against configured limits.",
			{},
			[usage, limits],
			"Comparison verified",
			{
				key: "healthcheck",
				category: "objects",
				count: undefined,
			},
			"example-beta",
		);
		for (const missing of ["limits-denied", "limits-missing"]) {
			fixture = missing;
			const report = await turn(
				"Compare healthcheck usage and configured limit; would two fit?",
				{ key: "healthcheck", count: 2 },
				[usage, limits],
				"Capacity unknown · requested 2",
				{ key: "healthcheck", category: "objects", count: 2 },
				"example-beta",
			);
			expect(formatTenantQuotaSummary(report!)).toContain("Comparison unverified");
			expect(formatTenantQuotaSummary(report!)).toContain(
				`Limits endpoint · HTTP ${missing === "limits-denied" ? 403 : 200}`,
			);
		}
		fixture = "zero-conflict";
		await turn(
			"Compare healthcheck usage and configured limit; would two fit?",
			{ key: "healthcheck", count: 2 },
			[usage, limits],
			"Capacity unknown · requested 2",
			{
				key: "healthcheck",
				category: "objects",
				count: 2,
			},
			"example-beta",
		);
		fixture = "normal";
		await turn(
			"Compare again after reconciliation.",
			{ followUp: true, count: 2 },
			[usage, limits],
			"Comparison verified",
			{
				key: "healthcheck",
				category: "objects",
				count: undefined,
			},
			"example-beta",
		);
		await turn(
			"Could I add three GB of healthchecks?",
			{ key: "healthcheck", count: 3 },
			[],
			"object count",
			undefined,
			"example-beta",
		);
		await turn(
			"Could I add 3GiB of healthchecks and explain storage quotas?",
			{ key: "healthcheck", count: 3, followUp: true },
			[usage],
			"remaining 3",
			{ key: "healthcheck", count: undefined },
			"example-beta",
		);
		await turn(
			"Show healthcheck inventory in namespace demo and explain the quota policy.",
			{ key: "healthcheck", inventoryNamespace: "default" },
			[usage, inventory],
			"2 visible on the returned page",
			{ key: "healthcheck", count: undefined },
			"example-beta",
		);
		await turn(
			"Show the static components quota.",
			{ key: "static_asset", count: 1 },
			[],
			"Which exact quota key",
			undefined,
			"example-beta",
		);
		await turn(
			"Show the `static_asset` quota.",
			{ key: "ui_component" },
			[usage, limits],
			"static_asset · quota counter unavailable",
			{ key: "static_asset", count: undefined },
			"example-beta",
		);

		await turn("Can I add three more?", {}, [], "Which quota and quantity", undefined, "gamma");
		admitTenantQuotaIntent(snapshot("gamma", "demo", fixture), owner, "Thanks for the help.");
		await turn(
			"Healthchecks.",
			{ key: "healthchecks", count: 3 },
			[usage],
			"remaining 3",
			{ key: "healthcheck", count: undefined },
			"gamma",
		);
		await turn("Can I add three more?", {}, [], "Which quota and quantity", undefined, "epsilon");
		updateTenantQuotaScope(snapshot("zeta", "demo", fixture), owner);
		await turn(
			"Healthchecks.",
			{ key: "healthchecks", count: 3 },
			[usage],
			"remaining 3",
			{ key: "healthcheck", count: undefined },
			"epsilon",
		);
		await turn(
			"Healthchecks.",
			{ key: "healthchecks", count: 3 },
			[usage],
			"remaining 3",
			{
				key: "healthcheck",
				count: undefined,
			},
			"delta",
		);
	} finally {
		fetcher.mockRestore();
	}
});

const compoundChecks = [
	{ key: "healthcheck", count: 3 },
	{ key: "origin_pool", count: 2 },
];

test("prepares multiple exact capacity checks without treating create instructions as quota checks", () => {
	for (const question of [
		"Can I add 3 health checks and 2 origin pools?",
		"Would three healthchecks and two origin pools fit?",
		"Check capacity for 3 healthchecks and 2 origin pools.",
	]) {
		expect(resolveTenantQuotaIntent(question, undefined, undefined)).toEqual({
			query: { checks: compoundChecks, category: "objects" },
		});
	}
	expect(resolveTenantQuotaIntent("Add 3 healthchecks and 2 origin pools.", undefined, undefined)).toBeUndefined();
	expect(
		resolveTenantQuotaIntent("Can I add 3 healthchecks and 2 origin pools, then create them?", undefined, undefined),
	).toEqual({ query: { checks: compoundChecks, category: "objects" } });
	expect(resolveTenantQuotaIntent("Can I add 0 healthchecks and 2 origin pools?", undefined, undefined)).toMatchObject(
		{ clarification: "Use a positive safe integer for the requested object count." },
	);
});

test("a compound capacity report shares one observation and captures all requested verdicts", async () => {
	const requests: string[] = [];
	const original = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
		const url = new URL(String(input));
		requests.push(`${init?.method} ${url.pathname}`);
		return Response.json({
			objects: {
				healthcheck: { usage: { current: 3 }, limit: { maximum: 6 } },
				origin_pool: { usage: { current: 4 }, limit: { maximum: 5 } },
				namespace: { usage: { current: 1 }, limit: { maximum: 10 } },
			},
		});
	}) as typeof fetch);
	try {
		const query = { category: "objects", checks: compoundChecks } as const;
		const report = await queryTenantQuotas(snapshot("example-alpha", "demo", "normal"), query);
		expect(requests).toEqual([`GET ${QUOTA_USAGE_PATH}`]);
		expect(report).toMatchObject({
			report: { checks: compoundChecks, rows: [{ key: "healthcheck" }, { key: "origin_pool" }] },
		});
		if (!("report" in report)) throw new Error(report.clarification);
		const summary = formatTenantQuotaSummary(report.report);
		expect(summary).toContain("healthcheck · Fits · Requested 3 · Available 3 · Shortfall 0");
		expect(summary).toContain("origin_pool · Insufficient capacity · Requested 2 · Available 1 · Shortfall 1");
	} finally {
		original.mockRestore();
	}
});

test.each([
	["Can I create one healthcheck? Include the remaining capacity.", 1],
	["Can we add two health checks and show the remaining headroom?", 2],
] as const)("includes remaining capacity from the requested object count in %s", (question, count) => {
	expect(resolveTenantQuotaIntent(question, undefined, undefined)).toEqual({
		query: { key: "healthcheck", category: "objects", count },
	});
});

test("keeps capacity, limits and the explicit inventory namespace in a single check", () => {
	for (const question of [
		"Can I add 3 healthchecks, compare usage against configured limits, and count healthchecks visible in Demo-A?",
		"Can I add 3 health checks and compare against configured limits and show health check inventory in namespace Demo-A?",
	]) {
		expect(resolveTenantQuotaIntent(question, undefined, undefined, "different")).toEqual({
			query: { key: "healthcheck", category: "objects", count: 3, verifyLimits: true, inventoryNamespace: "Demo-A" },
		});
	}
});
