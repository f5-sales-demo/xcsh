import { expect, spyOn, test } from "bun:test";
import type { TUI } from "@f5-sales-demo/pi-tui";
import { QUOTA_LIMITS_PATH, QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { Settings } from "../src/config/settings";
import { BorderedLoader } from "../src/modes/components/bordered-loader";
import { ConnectionChoiceComponent } from "../src/modes/components/selector-frame";
import { TenantQuotaReportComponent } from "../src/modes/components/tenant-quota-report";
import { getThemeByName, setThemeInstance } from "../src/modes/theme/theme";
import type { InteractiveModeContext } from "../src/modes/types";
import type { ContextExecutionSnapshot } from "../src/services/context-execution";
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

test("the expanded quota classifier covers 120 development turns and the frozen holdout", async () => {
	const root = `${import.meta.dir}/fixtures/tenant-quotas/`;
	for (const [name, size, required] of [
		["development", 120, 120],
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

test("the quota picker does not read on cancel and switches categories with one observation", async () => {
	await Settings.init({ inMemory: true });
	const theme = (await getThemeByName("xcsh-dark"))!;
	setThemeInstance(theme);
	const calls: string[] = [];
	const fetcher = spyOn(globalThis, "fetch").mockImplementation(
		withPreconnect(async (input, init) => {
			expect(init?.method).toBe("GET");
			calls.push(new URL(String(input)).pathname);
			return Response.json({
				objects: { healthcheck: { usage: { current: 2 }, limit: { maximum: 5 } } },
				resources: { compute: { usage: { current: 0.5 }, limit: { maximum: 2.0 } } },
				apis: {},
			});
		}),
	);
	const ui = { terminal: { rows: 35 }, requestRender() {} } as TUI;
	const manager = {
		getSessionId: () => "picker",
		getLeafId: () => null,
		appendCustomEntry() {},
	};
	const actions: Array<"escape" | "objects" | "resources"> = [];
	const seen: string[] = [];
	const ctx = {
		settings: {
			get: (key: string) =>
				key === "xcsh.contextAuthority" ? "context" : key === "bash.environment" ? snapshot.environment : [],
		},
		sessionManager: manager,
		showHookCustom<T>(factory: Parameters<InteractiveModeContext["showHookCustom"]>[0]): Promise<T> {
			return new Promise(resolve => {
				const component = factory(ui, theme, {} as never, value => {
					if (component instanceof BorderedLoader) component.dispose();
					resolve(value as T);
				});
				if (component instanceof ConnectionChoiceComponent) {
					const screen = Bun.stripANSI(component.render(120).join("\n"));
					expect(screen).toContain("Quota categories");
					expect(screen).toContain("API Limits");
					expect(screen).toContain("Enter: open category");
					const action = actions.shift();
					if (action === "escape") component.handleInput("\x1b");
					else {
						component.handleInput("\x1b[B");
						if (action === "resources") expect(screen).toContain("Object counts and remaining capacity");
						component.handleInput("\r");
					}
				} else if (component instanceof TenantQuotaReportComponent) {
					seen.push(Bun.stripANSI(component.render(120).join("\n")));
					component.handleInput("\x1b");
				}
			});
		},
	} as unknown as InteractiveModeContext;
	try {
		actions.push("escape");
		await handleTenantQuotas("", ctx);
		expect(calls).toEqual([]);
		actions.push("objects", "resources", "escape");
		await handleTenantQuotas("", ctx);
		expect(seen[0]).toContain("Object quotas");
		expect(seen[1]).toContain("Resource quotas");
		expect(calls).toEqual([QUOTA_USAGE_PATH]);
	} finally {
		fetcher.mockRestore();
	}
});
