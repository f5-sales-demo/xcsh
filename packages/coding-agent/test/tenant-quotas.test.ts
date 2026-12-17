import { expect, spyOn, test } from "bun:test";
import { QUOTA_LIMITS_PATH, QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { type ContextExecutionSnapshot, runWithContextExecution } from "../src/services/context-execution";
import {
	formatTenantQuotaDetails,
	formatTenantQuotaSummary,
	parseTenantQuotaArgs,
	queryTenantQuotas,
	type TenantQuotaQuery,
} from "../src/services/tenant-quotas";
import type { ToolSession } from "../src/tools/index";
import { XcshTenantQuotasTool } from "../src/tools/xcsh-tenant-quotas";
import development from "./fixtures/tenant-quotas/development.json";
import heldOut from "./fixtures/tenant-quotas/held-out.json";

function snapshot(tenant: string, namespace: string, fixture: string): ContextExecutionSnapshot {
	return {
		authority: "context",
		source: "global",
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

function mockQuotaResponse(fixture: string, path: string): Response {
	if (path.endsWith("/healthchecks")) {
		if (fixture === "inventory-denied") return Response.json({}, { status: 403 });
		return Response.json({
			items: [{ name: "first" }, { name: "second" }],
			next_page_token: fixture === "paged" ? "more" : undefined,
		});
	}
	if (path === QUOTA_LIMITS_PATH) {
		const empty = fixture === "missing-limit";
		const maximum = fixture === "conflict" || fixture === "zero-conflict" ? 9 : 6;
		return Response.json({ objects: { healthcheck: empty ? {} : { limit: { maximum } } } });
	}
	if (path !== QUOTA_USAGE_PATH) throw new Error(`Unexpected request ${path}`);
	if (fixture === "offline") throw new Error("synthetic transport failure");
	const status = { forbidden: 403, unauthorized: 401, "rate-error": 429, unavailable: 503 }[fixture];
	if (status) return Response.json({}, { status });
	const used = {
		"one-left": 5,
		"at-limit": 6,
		"over-limit": 8,
		zero: 0,
		"zero-conflict": 0,
		"fractional-object": 1.25,
		"missing-usage": null,
	}[fixture];
	const limit = {
		zero: 0,
		"zero-conflict": 0,
		sentinel: -1,
		negative: -2,
		"missing-limit": null,
		"limit-fallback": null,
	}[fixture];
	const healthcheck = {
		usage: used === null ? {} : { current: used ?? 3 },
		limit: limit === null ? {} : { maximum: limit ?? 6 },
	};
	const namespaces = { namespace: { usage: { current: 4 }, limit: { maximum: 10 } } };
	const resources = { compute: { usage: { current: 1.25 }, limit: { maximum: 3.75 } } };
	const apiLimit = { rate: 4, burst: fixture === "api-partial" ? undefined : 12, unit: "per-second" };
	const legacyHealthcheck = {
		usage: { number: 3, current: fixture === "legacy-conflict" ? 4 : undefined },
		limit: { maximum: 6 },
	};
	const legacy = {
		quota_usage: { healthcheck: legacyHealthcheck, ...namespaces },
		float_quota_usage: { compute: { usage: { number: 1.25 }, limit: { maximum: 3.75 } } },
		api_limits: { search: apiLimit },
	};
	if (fixture === "legacy" || fixture === "legacy-conflict") return Response.json(legacy);
	return Response.json({
		objects:
			fixture === "bad-map"
				? null
				: { healthcheck, ...namespaces, ...(fixture === "collision" ? { search: healthcheck } : {}) },
		resources,
		apis: { search: { api_limit: apiLimit } },
		...(["both-maps", "bad-map"].includes(fixture)
			? { quota_usage: { healthcheck: { usage: { number: 9 }, limit: { maximum: 9 } } } }
			: {}),
	});
}

test("contains 60 unique conversations, including 12 held-out conversations", () => {
	expect(development).toHaveLength(48);
	expect(heldOut).toHaveLength(12);
	const conversations = [...development, ...heldOut];
	expect(new Set(conversations.map(row => row.id)).size).toBe(60);
	expect(conversations.every(row => row.turns.length >= 2 && row.turns.length <= 5)).toBe(true);
});

for (const conversation of [...development, ...heldOut]) {
	test(`tenant quota conversation: ${conversation.id}`, async () => {
		const owner = { getSessionId: () => conversation.id };
		const tool = new XcshTenantQuotasTool({
			settings: { get: () => undefined },
			getSessionManager: () => owner,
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
					const result = await tool.execute("fixture", (action.query ?? {}) as TenantQuotaQuery);
					return result.content[0]?.type === "text" ? result.content[0].text : "";
				});
				expect(content).toContain(turn.verdict);
				expect(content).not.toContain("synthetic-only");
				expect(calls).toEqual(turn.allowedCalls);
			} finally {
				fetcher.mockRestore();
			}
		}
	});
}

test("details show sorted unique rows and endpoint status without repeating the overview", async () => {
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => mockQuotaResponse("normal", new URL(String(input)).pathname),
			{ preconnect: () => {} },
		),
	);
	try {
		const result = await queryTenantQuotas(snapshot("alpha", "demo", "normal"), {});
		if (!("report" in result)) throw new Error("Expected a report");
		const details = formatTenantQuotaDetails(result.report);
		expect(details).toContain("Usage endpoint · HTTP 200");
		expect(details.indexOf("healthcheck")).toBeLessThan(details.indexOf("namespace · used"));
		expect(details.match(/healthcheck/g)).toHaveLength(1);
		expect(details).not.toContain("Complete for the returned counters");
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
		const bound = snapshot("alpha", "demo", "normal");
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
		const first = snapshot("alpha", "demo", "normal");
		await queryTenantQuotas(first, parseTenantQuotaArgs("healthcheck --count 1"), owner);
		const modelArgs = { key: "", category: "objects", count: 3, followUp: true, inventoryNamespace: "" } as const;
		const result = await runWithContextExecution(first, () => tool.execute("same-tenant", modelArgs));
		expect(result.details).toMatchObject({ key: "healthcheck", count: 3 });

		const changed = snapshot("beta", "another-app", "normal");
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
			`alpha.example.invalid GET ${QUOTA_USAGE_PATH}`,
			`alpha.example.invalid GET ${QUOTA_USAGE_PATH}`,
			`beta.example.invalid GET ${QUOTA_USAGE_PATH}`,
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
		const bound = snapshot("alpha", "demo", "normal");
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
