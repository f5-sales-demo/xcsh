import { expect, spyOn, test } from "bun:test";
import { parseSgrMouse, type TUI } from "@f5-sales-demo/pi-tui";
import { QUOTA_LIMITS_PATH, QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { Settings } from "../src/config/settings";
import { TenantQuotaTable } from "../src/modes/components/tenant-quota-table";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import { type ContextExecutionSnapshot, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import {
	classifyTenantQuotaResponse,
	quotaClassification,
	resolveTenantQuotaIntent,
} from "../src/services/tenant-quota-intent";
import { formatTenantQuotaSummary, serializeTenantQuotaReport } from "../src/services/tenant-quota-report";
import {
	admitTenantQuotaIntent,
	latestTenantQuotaReport,
	queryTenantQuotas,
	type TenantQuotaQuery,
	type TenantQuotaRequest,
	validateTenantQuotaQuery,
} from "../src/services/tenant-quotas";
import { handleTenantQuotas } from "../src/slash-commands/tenant-quotas";
import consoleUsage from "./fixtures/tenant-quotas/console-usage.json";

test("combines categories, quantities, and explicitly scoped inventory", () => {
	expect(
		resolveTenantQuotaIntent(
			"Show API rate and burst limits, can we add three health checks, and show origin pool inventory in namespace demo?",
			undefined,
			undefined,
		),
	).toEqual({
		query: {
			requests: [
				{ category: "apis" },
				{ category: "objects", key: "healthcheck", count: 3 },
				{ category: "objects", key: "origin_pool", inventoryNamespace: "demo" },
			],
		},
	});
});

test("leaves inventory field definitions for documentation routing", () => {
	const question = "What does inventory dns_info describe?";
	expect(resolveTenantQuotaIntent(question, undefined, undefined)).toBeUndefined();
	expect(quotaClassification(question, [], undefined)).toBeUndefined();
});

test("keeps API rate limits at category scope inside a compound turn", () => {
	expect(
		resolveTenantQuotaIntent(
			"Show the API rate limits, check if I can add three healthchecks against the configured limit, and show healthcheck inventory in namespace demo.",
			undefined,
			undefined,
		),
	).toEqual({
		query: {
			requests: [
				{ category: "apis" },
				{ key: "healthcheck", category: "objects", count: 3, verifyLimits: true },
				{ key: "healthcheck", category: "objects", inventoryNamespace: "demo" },
			],
		},
	});
});

test("preserves grouped capacity and independent evidence requests", () => {
	const health = { key: "healthcheck", category: "objects" as const };
	const origin = { key: "origin_pool", category: "objects" as const };
	expect(
		resolveTenantQuotaIntent(
			"Can I add three healthchecks and two origin pools; verify origin pools against the configured limit; show healthcheck inventory in namespace demo.",
			undefined,
			undefined,
		),
	).toEqual({
		query: {
			requests: [
				{ ...health, count: 3 },
				{ ...origin, count: 2 },
				{ ...origin, verifyLimits: true },
				{ ...health, inventoryNamespace: "demo" },
			],
		},
	});
	expect(
		resolveTenantQuotaIntent(
			"Check capacity for three healthchecks and verify origin pools against the configured limit.",
			undefined,
			undefined,
		),
	).toEqual({
		query: {
			requests: [
				{ ...health, count: 3 },
				{ ...origin, verifyLimits: true },
			],
		},
	});
});

test("a newly named kind cannot inherit a previous counter", () => {
	const last = { key: "healthcheck", category: "objects" as const };
	expect(resolveTenantQuotaIntent("Can I fit three more HTTP load balancers?", last, undefined)).toEqual({
		query: { key: "http_loadbalancer", category: "objects", count: 3 },
	});
	expect(resolveTenantQuotaIntent("Can I fit three more invented widgets?", last, undefined)).toHaveProperty(
		"clarification",
	);
	for (const question of ["What are our API rate limits?", "What’s the API rate limit?"]) {
		expect(resolveTenantQuotaIntent(question, last, undefined)).toEqual({ query: { category: "apis" } });
	}
});

test("validates the entire compound argument before a read", () => {
	expect(
		validateTenantQuotaQuery({
			requests: [{ category: "apis" }, { key: "healthcheck", inventoryNamespace: "../other" }],
		}),
	).toBeDefined();
});

test("the expanded quota classifier covers 126 development turns and the frozen holdout", async () => {
	const root = `${import.meta.dir}/fixtures/tenant-quotas/`;
	for (const [name, size, required] of [
		["development", 126, 126],
		["holdout", 60, 57],
	] as const) {
		const entries = (await Bun.file(`${root}browsing-${name}.json`).json()) as {
			prompt: string;
			expected: object | null;
			namespace?: string;
			last?: TenantQuotaQuery;
			observed?: TenantQuotaRequest[];
		}[];
		expect(entries).toHaveLength(size);
		if (name === "holdout") {
			const contract = await Bun.file(`${root}browsing-holdout.json`).arrayBuffer();
			expect(new Bun.CryptoHasher("sha256").update(contract).digest("hex")).toBe(
				"505f0ec120d5803bcc6e211c5147a996818f9bcfca4d372e363fb6e1b3a57d81",
			);
		}
		const misses: string[] = [];
		for (const entry of entries) {
			const actual = resolveTenantQuotaIntent(entry.prompt, entry.last, undefined, entry.namespace, entry.observed);
			const clean = JSON.parse(JSON.stringify(actual ?? null));
			if (!Bun.deepEquals(clean, entry.expected)) misses.push(JSON.stringify({ ...entry, actual }));
			if (entry.expected === null) expect(actual, entry.prompt).toBeUndefined();
		}
		expect(misses.length, misses.join("\n")).toBeLessThanOrEqual(size - required);
	}
});

const snapshot: ContextExecutionSnapshot = {
	authority: "context",
	sensitiveKeys: ["XCSH_API_TOKEN"],
	environment: {
		XCSH_API_URL: "https://quota.example.test",
		XCSH_API_TOKEN: "synthetic-quota-token",
		XCSH_CONTEXT_NAME: "quota-test",
		XCSH_NAMESPACE: "demo",
	},
};

test("retains the chosen quota when asked to include remaining capacity", () => {
	const prompt = "Can I create one healthcheck? Include the remaining capacity.";
	const request = { key: "healthcheck", category: "objects", count: 1 } as const;
	expect(resolveTenantQuotaIntent(prompt, undefined, undefined)).toEqual({ query: request });
	expect(quotaClassification(prompt, [])?.choices).toEqual([[request]]);
	expect(
		resolveTenantQuotaIntent("List healthchecks. Include the remaining capacity.", undefined, undefined),
	).toBeUndefined();
});

test("answers explicit tenant API throttling requests locally", () => {
	for (const question of [
		"Fetch the tenant API throttling quotas.",
		"Get our tenant-wide API throttling limits.",
		"Show the tenant API throttles.",
		"Could you fetch the current tenant API throttle limits?",
	]) {
		expect(resolveTenantQuotaIntent(question, undefined, undefined), question).toEqual({
			query: { category: "apis" },
		});
	}
	expect(
		resolveTenantQuotaIntent("Fetch the tenant API throttling configuration.", undefined, undefined),
	).toBeUndefined();
});

test("only a validated choice can produce a tool argument", () => {
	const question = "Put our tenant throttling envelope on screen.";
	expect(resolveTenantQuotaIntent(question, undefined, undefined)).toBeUndefined();
	const input = quotaClassification(question, [])!;
	expect(input.clauses).toEqual([question]);
	expect(input.choices).toEqual([[{ category: "apis" }]]);
	expect(classifyTenantQuotaResponse("[0]", input)).toEqual({ query: { category: "apis" } });
	for (const invalid of [undefined, "null", "[1]", "[0,0]", '["0"]', '{"key":"namespace"}']) {
		expect(classifyTenantQuotaResponse(invalid, input)).toHaveProperty("clarification");
	}
	expect(quotaClassification("Where are the docs for API rate limits?", [])).toBeUndefined();
});

test("validates utility selections in clause order with their exact namespace", () => {
	const quote = "Verify healthcheck quota against configured limits; show healthcheck inventory in namespace demo.";
	const input = quotaClassification(quote, []);
	const health = { key: "healthcheck", category: "objects" as const };
	expect(input).toEqual({
		question: quote,
		clauses: ["Verify healthcheck quota against configured limits", "show healthcheck inventory in namespace demo."],
		choices: [[{ ...health, verifyLimits: true }], [{ ...health, inventoryNamespace: "demo" }]],
	});
	expect(classifyTenantQuotaResponse("[0,0]", input!)).toEqual({
		query: {
			requests: [
				{ ...health, verifyLimits: true },
				{ ...health, inventoryNamespace: "demo" },
			],
		},
	});
	expect(classifyTenantQuotaResponse("[0,1]", input!)).toHaveProperty("clarification");
});

test("projects ordered evidence and deduplicates reads without hiding conflict or pagination", async () => {
	const wire: string[] = [];
	const inventory = "/api/config/namespaces/demo/healthchecks";
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async (input, init) => {
			const path = new URL(String(input)).pathname;
			expect(init?.method).toBe("GET");
			wire.push(path);
			switch (path) {
				case QUOTA_USAGE_PATH:
					return Response.json({ objects: { healthcheck: { usage: { current: 2 }, limit: { maximum: 6 } } } });
				case QUOTA_LIMITS_PATH:
					return Response.json({ objects: { healthcheck: { limit: { maximum: 5 } } } });
				case inventory:
					return Response.json({ items: [{}], next_page_token: "next" });
				default:
					throw new Error(`Unexpected request ${path}`);
			}
		}),
	);
	try {
		const result = await queryTenantQuotas(snapshot, {
			requests: [
				{ category: "resources" },
				{ key: "healthcheck", count: 3, verifyLimits: true, inventoryNamespace: "demo" },
				{ key: "healthcheck", count: 2, inventoryNamespace: "demo" },
			],
		});
		expect(wire).toEqual([QUOTA_USAGE_PATH, QUOTA_LIMITS_PATH, inventory]);
		if (!("report" in result)) throw new Error(result.clarification);
		const report = result.report;
		expect(report.completeness).toBe("Partial quota data");
		expect(report.requests?.map(section => section.report.rows[0]?.comparison?.outcome)).toEqual([
			undefined,
			"conflict",
			undefined,
		]);
		expect(report.requests?.[2].report.rows[0].maximum).toBe(6);
		const visible = formatTenantQuotaSummary(report);
		expect(visible.indexOf("Resource quotas")).toBeLessThan(visible.indexOf("Capacity unknown"));
		expect(visible).toContain("more pages available");
		const csv = serializeTenantQuotaReport(report, "csv");
		expect(csv).toContain("inventory_namespace,inventory_status,inventory_visible,inventory_more");
		expect(csv).toContain('"conflict"');
		expect(csv).toContain('"demo",200,1,true');
		expect(JSON.parse(serializeTenantQuotaReport(report, "json")).report.requests).toHaveLength(3);

		wire.length = 0;
		const invalid = await queryTenantQuotas(snapshot, {
			requests: [{ category: "apis" }, { key: "namespace", inventoryNamespace: "demo" }],
		});
		expect(invalid).toHaveProperty("clarification");
		expect(wire).toEqual([]);
	} finally {
		fetcher.mockRestore();
	}
});

test("a context change during usage cancels remaining reads and discards the observation", async () => {
	const wire: string[] = [];
	let current = true;
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async input => {
			wire.push(new URL(String(input)).pathname);
			current = false;
			return Response.json({ objects: {} });
		}),
	);
	try {
		const owner = { getSessionId: () => "current" };
		const result = await queryTenantQuotas(
			snapshot,
			{ requests: [{ key: "healthcheck", verifyLimits: true, inventoryNamespace: "demo" }, { category: "apis" }] },
			owner,
			undefined,
			() => current,
		);
		expect(result).toHaveProperty("clarification");
		expect(wire).toEqual([QUOTA_USAGE_PATH]);
		expect(admitTenantQuotaIntent(snapshot, owner, "Refresh that.")).toBeUndefined();
	} finally {
		fetcher.mockRestore();
	}
});

test("restore follows only the current branch and drops a namespace inventory on namespace change", async () => {
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async () =>
			Response.json({
				objects: { healthcheck: { usage: { current: 2 }, limit: { maximum: 5 } } },
				items: [],
			}),
		),
	);
	try {
		const result = await queryTenantQuotas(snapshot, { key: "healthcheck", inventoryNamespace: "demo" });
		if (!("report" in result)) throw new Error(result.clarification);
		const branch = [
			{
				id: "quota",
				timestamp: new Date().toISOString(),
				parentId: null,
				type: "custom" as const,
				customType: "xcsh_quota_observation",
				data: result.report,
			},
		];
		const owner = {
			getSessionId: () => "resumed",
			getBranch: () => branch,
			getLeafId: () => branch.at(-1)?.id ?? null,
		};
		expect(latestTenantQuotaReport(snapshot, owner)).toBe(result.report);
		const changed = { ...snapshot, environment: { ...snapshot.environment, XCSH_NAMESPACE: "other" } };
		expect(admitTenantQuotaIntent(changed, owner, "Refresh that.")).toMatchObject({ query: { key: "healthcheck" } });
		expect(admitTenantQuotaIntent(changed, owner, "Refresh that.")).not.toMatchObject({
			query: { inventoryNamespace: "demo" },
		});
		branch.pop();
		expect(latestTenantQuotaReport(changed, owner)).toBeUndefined();
		expect(admitTenantQuotaIntent(changed, owner, "Refresh that.")).toBeUndefined();
	} finally {
		fetcher.mockRestore();
	}
});

function withPreconnect(implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>): typeof fetch {
	return Object.assign(implementation, { preconnect() {} });
}

test("quota browsing opens the Console tabs, shares reads and preserves tab state on refresh", async () => {
	await Settings.init({ inMemory: true });
	const theme = (await getThemeByName("xcsh-dark"))!;
	setThemeInstance(theme);
	let calls = 0;
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async (input, init) => {
			expect(init?.method).toBe("GET");
			expect(new URL(String(input)).pathname).toBe(QUOTA_USAGE_PATH);
			calls++;
			return calls === 2
				? new Response(null, { status: 403 })
				: Response.json(
						calls === 1
							? consoleUsage
							: {
									...consoleUsage,
									objects: {
										...consoleUsage.objects,
										zeta_check: { ...consoleUsage.objects.zeta_check, display_name: "Updated check" },
									},
								},
					);
		}),
	);
	const ui = { terminal: { rows: 34 }, requestRender() {} } as TUI;
	const manager = {
		getSessionId: () => "browser",
		getLeafId: () => null,
		appendCustomEntry() {},
	};
	const ctx = {
		settings: {
			get: (key: string) =>
				key === "xcsh.contextAuthority" ? "context" : key === "bash.environment" ? snapshot.environment : [],
		},
		sessionManager: manager,
		showHookCustom<T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]): Promise<T> {
			return new Promise((resolve, reject) => {
				const component = factory(ui, theme, {} as never, value => resolve(value as T));
				Promise.resolve(component)
					.then(async view => {
						if (!(view instanceof TenantQuotaTable)) throw new Error("Expected the quota table");
						const screen = () => Bun.stripANSI(view.render(120).join("\n"));
						const wait = async (text: string) => {
							for (let attempt = 0; attempt < 20 && !screen().includes(text); attempt++) await Bun.sleep(5);
							expect(screen()).toContain(text);
						};
						await wait("zeta_check");
						expect(screen()).toContain("[Object Limits]");
						for (const label of [
							"Quota Type",
							"Object Name",
							"Quota Value",
							"Current Usage",
							"Quota Used",
							"Description",
						])
							expect(screen()).toContain(label);
						expect(screen().indexOf("alpha_check")).toBeLessThan(screen().indexOf("zeta_check"));
						view.routeMouse(parseSgrMouse("\x1b[<65;10;10M")!);
						expect(screen()).toContain("Selected 2");
						view.routeMouse(parseSgrMouse("\x1b[<64;10;10M")!);
						expect(screen()).toContain("Selected 1");
						view.handleInput?.("zeta_check");
						expect(screen()).toContain("zeta_check");
						expect(screen()).not.toContain("alpha_check");
						view.handleInput?.("\t");
						expect(screen()).toContain("[API Limits]");
						expect(screen()).toContain("60 per minute");
						view.handleInput?.("\t");
						expect(screen()).toContain("[Resource Limits]");
						expect(screen()).toContain("Not applicable");
						expect(screen()).toContain("N/A");
						view.handleInput?.("\x1b[Z");
						view.handleInput?.("\x1b[Z");
						expect(screen()).toContain("Search > zeta_check");
						expect(calls).toBe(1);
						view.handleInput?.("\x1b[15~");
						await wait("Refresh failed");
						expect(screen()).toContain("zeta_check");
						view.handleInput?.("\x1b[15~");
						await wait("Updated");
						expect(screen()).not.toContain("Refresh failed");
						view.handleInput?.("\r");
						expect(screen()).toContain("Exact key");
						expect(screen()).toContain("zeta_check");
						view.handleInput?.("\x1b");
						expect(screen()).toContain("Search > zeta_check");
						view.handleInput?.("\x1b");
						view.handleInput?.("\x1b");
					})
					.catch(reject);
			});
		},
	} as unknown as InteractiveModeContext;
	try {
		await handleTenantQuotas("", ctx);
		expect(calls).toBe(3);
	} finally {
		fetcher.mockRestore();
	}
});

test("changing the quota context closes the table and aborts its pending observation", async () => {
	await Settings.init({ inMemory: true });
	const theme = (await getThemeByName("xcsh-dark"))!;
	const response = Promise.withResolvers<Response>();
	const started = Promise.withResolvers<AbortSignal | null | undefined>();
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async (_input, init) => {
			started.resolve(init?.signal);
			return response.promise;
		}),
	);
	const ui = { terminal: { rows: 34 }, requestRender() {} } as TUI;
	const appendCustomEntry = spyOn({ appendCustomEntry() {} }, "appendCustomEntry");
	const ctx = {
		settings: {
			get: (key: string) =>
				key === "xcsh.contextAuthority" ? "context" : key === "bash.environment" ? snapshot.environment : [],
		},
		sessionManager: { getSessionId: () => "browser", getLeafId: () => null, appendCustomEntry },
		showHookCustom<T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]): Promise<T> {
			return new Promise(resolve => factory(ui, theme, {} as never, value => resolve(value as T)));
		},
	} as unknown as InteractiveModeContext;
	try {
		const table = handleTenantQuotas("--category apis", ctx);
		const signal = await started.promise;
		expect(signal?.aborted).toBeFalse();
		setContextExecutionDelegatedTenant(ctx.settings, "https://new-tenant.example.test");
		await table;
		expect(signal?.aborted).toBeTrue();
		response.resolve(Response.json(consoleUsage));
		await Bun.sleep(0);
		expect(appendCustomEntry).not.toHaveBeenCalled();
	} finally {
		response.resolve(Response.json(consoleUsage));
		fetcher.mockRestore();
	}
});
