import { expect, it } from "bun:test";
import { Settings } from "../src/config/settings";
import {
	consoleInventoryLink,
	consoleInventoryRoutes,
	inventoryCollectionPath,
	newConsoleInventoryQuery,
	readConsoleCollection,
	resolveInventoryScope,
	searchInventoryRoutes,
} from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import { readConsoleInventoryRoute } from "../src/services/console-inventory-read";
import { captureNextContextExecution } from "../src/services/context-execution";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { iamCollections, iamListPath } from "../src/services/xcsh-iam-paths";

const signal = new AbortController().signal;
const routes = consoleInventoryRoutes();
const origin = routes.find(
	route => route.label === "Origin Pools" && route.workspace === "web-app-and-api-protection",
)!;

it("discovers every standalone Console list by its canonical route ID", () => {
	expect(routes).toHaveLength(325);
	expect(new Set(routes.map(route => route.id)).size).toBe(325);
	for (const route of routes) {
		expect(searchInventoryRoutes(route.id).map(result => result.id)).toEqual([route.id]);
		expect(route.breadcrumbs.at(-1)).toBe(route.label);
		expect(route.reader || route.unavailable).toBeTruthy();
	}
});

it("resolves grounded requests and reports ambiguous workspaces", () => {
	const request = consoleInventoryIntent("Show origin pools in namespace demo");
	expect(request?.kind).toBe("clarify");
	const scoped = consoleInventoryIntent("Show origin pools in Web App & API Protection in namespace demo");
	expect(scoped).toEqual({ kind: "list", routeId: origin.id, namespace: "demo" });
	expect(consoleInventoryIntent("Delete origin pools in namespace demo")).toBeUndefined();
	expect(consoleInventoryIntent("Explain how to list origin pools")).toBeUndefined();
});

it("exercises the projected collection contract for each registered route and access mode", async () => {
	let tested = 0;
	for (const route of routes) {
		if (route.reader?.kind !== "collection") continue;
		for (const mode of route.reader.modes) {
			const scope = resolveInventoryScope(route, undefined, "demo");
			if ("error" in scope) throw new Error(scope.error);
			const path = inventoryCollectionPath(route.id, scope.namespace, mode);
			expect(path).toMatch(/^\/api\//);
			const query = newConsoleInventoryQuery(route, scope.namespace);
			const rows = await readConsoleCollection(
				{ status: 200, body: { items: [{ name: "second" }, { name: "first" }] } },
				query,
				{ tenant: "fixture", namespace: scope.namespace },
				signal,
			);
			expect(rows.rows.map(row => row[0])).toEqual(["first", "second"]);
			tested++;
		}
	}
	expect(tested).toBeGreaterThan(215);
});

it("keeps shared collections distinct and applies fixed and tenant scope bindings", () => {
	const matches = routes.filter(route => route.label === "Origin Pools");
	expect(matches.map(route => route.workspace).sort()).toEqual([
		"distributed-apps",
		"multi-cloud-app-connect",
		"web-app-and-api-protection",
	]);
	expect(new Set(matches.map(route => inventoryCollectionPath(route.id, "demo", "direct"))).size).toBe(1);
	const fixed = routes.find(route => route.label === "HTTP Load Balancers" && route.scope.kind === "fixed")!;
	expect(resolveInventoryScope(fixed, undefined, "demo")).toEqual({ namespace: "default" });
	expect(resolveInventoryScope(fixed, "demo", "default")).toHaveProperty("error");
	const tenant = routes.find(route => route.reader?.kind === "iam")!;
	expect(resolveInventoryScope(tenant, undefined, "demo")).toEqual({ namespace: "" });
	expect(resolveInventoryScope(tenant, "demo")).toHaveProperty("error");
	expect(() => inventoryCollectionPath(origin.id, "../system", "direct")).toThrow();
});

it("distinguishes empty, denied and malformed collections and marks partial data", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const scope = { namespace: "demo", tenantId: "expected" };
	expect(readConsoleCollection({ status: 200, body: { items: null } }, query, scope, signal)).toMatchObject({
		rows: [],
		incomplete: false,
	});
	expect(() => readConsoleCollection({ status: 403, body: {} }, query, scope, signal)).toThrow(/denied/);
	expect(() => readConsoleCollection({ status: 200, body: {} }, query, scope, signal)).toThrow(/invalid collection/);
	expect(() =>
		readConsoleCollection({ status: 200, body: { items: [], tenant: "wrong" } }, query, scope, signal),
	).toThrow(/different tenant/);
	const rows = readConsoleCollection(
		{
			status: 200,
			body: {
				items: [
					{ name: "same", namespace: "demo", tenant: "expected", get_spec: { secret: "never project" } },
					{ name: "same", namespace: "demo", tenant: "expected" },
					{ name: "wrong", namespace: "different", tenant: "expected" },
					{ name: "wrong-tenant", namespace: "demo", tenant: "different" },
				],
				next_page_token: "private token",
			},
		},
		query,
		scope,
		signal,
	);
	expect(rows).toMatchObject({ rows: [["same", "demo"]], incomplete: true, matched: 1 });
});

it("uses the route and scope from the referenced card for follow-ups", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const card = {
		...readConsoleCollection({ status: 200, body: { items: [] } }, query, { namespace: "demo" }, signal),
		version: 1 as const,
		id: "card",
		scope: "active",
		query,
		title: origin.label,
		breadcrumbs: origin.breadcrumbs,
		tenant: "fixture",
	};
	for (const prompt of ["next page", "show 50 rows per page", "Use a page size of 50"])
		expect(consoleInventoryIntent(prompt, card)).toEqual({
			kind: "clarify",
			message: "Use scrollback to browse the inventory.",
		});
	expect(consoleInventoryIntent("filter name contains origin", card)).toMatchObject({
		kind: "update",
		query: { filters: { name: "origin" } },
	});
	expect(consoleInventoryIntent("Show only Name", card)).toMatchObject({
		kind: "update",
		query: { columns: ["name"] },
	});
	expect(consoleInventoryIntent("details for origin-a", card)).toMatchObject({
		kind: "update",
		query: { filters: { exactName: "origin-a" }, namespace: "demo" },
	});
	expect(consoleInventoryIntent("full values", card)?.kind).toBe("details");
	expect(consoleInventoryIntent("details for origin-a")).toBeUndefined();
	expect(consoleInventoryIntent("show HTTP load balancers in namespace demo", card)).toBeUndefined();
});

it("links to the active namespace while reading rows from the requested namespace", () => {
	const active = "default";
	const context = {
		mode: "direct" as const,
		base: "https://synthetic.console.ves.volterra.io",
		namespace: "requested",
	};
	const binding = resolveInventoryScope(origin, "requested", active);
	expect(binding).toEqual({ namespace: "requested" });
	expect(consoleInventoryLink(context, origin, active)?.url).toBe(
		`${context.base}/web/workspaces/web-app-and-api-protection/namespaces/default/manage/load_balancers/origin_pools`,
	);
	expect(consoleInventoryLink(context, origin)).toBeUndefined();
});

it("uses verified Console evidence for every route and access mode", () => {
	for (const route of routes) {
		for (const mode of ["direct", "managed_support"] as const) {
			const base = "https://synthetic.console.ves.volterra.io";
			const context = { mode, base: mode === "managed_support" ? `${base}/managed_tenant/fixture` : base };
			const link = consoleInventoryLink(context, route, "demo");
			expect((link?.evidence ?? null) === route.consoleLinks[mode]).toBe(true);
		}
	}
});

it("uses the dedicated namespace and IAM list shapes on the bound client", async () => {
	const settings = Settings.isolated({
		"xcsh.contextAuthority": "context",
		"bash.environment": {
			XCSH_API_URL: "https://synthetic.console.ves.volterra.io",
			XCSH_API_TOKEN: "fixture-token",
			XCSH_CONTEXT_NAME: "fixture",
			XCSH_NAMESPACE: "demo",
		},
	});
	const execution = captureNextContextExecution(settings);
	for (const route of routes.filter(route => ["iam", "namespaces"].includes(route.reader?.kind ?? ""))) {
		const run = async (delegated: boolean) => {
			const base = execution.environment.XCSH_API_URL! + (delegated ? "/managed_tenant/fixture" : "");
			const reader = route.reader!;
			const collection = reader.kind === "iam" ? reader.collection : undefined;
			const path = collection ? iamListPath(collection, false) : "/api/web/namespaces";
			const client = new XCSHApiClient({
				apiUrl: base,
				apiToken: "fixture-token",
				...(delegated && { delegatedTenant: { tenantId: "tenant-id", routeName: "fixture" } }),
				fetch: async (url, init) => {
					expect(String(url)).toBe(base + path);
					expect(init?.method).toBe("GET");
					expect(init?.redirect).toBe("error");
					expect(new Headers(init?.headers).get("Authorization")).toBe("APIToken fixture-token");
					return Response.json({
						[collection === "groups" ? "user_groups" : "items"]: [{ name: "example", tenant: "tenant-id" }],
					});
				},
			});
			const query = newConsoleInventoryQuery(route);
			const result = await readConsoleInventoryRoute(
				route,
				query,
				client,
				{ tenantId: "tenant-id" },
				settings,
				execution,
				signal,
			);
			expect(result.matched).toBe(1);
			expect(result.rows[0]?.[0]).toBe("example");
		};
		await run(false);
		await run(true);
	}
	expect(
		routes.filter(route => Object.values(iamCollections).some(collection => collection.route === route.id)).length,
	).toBe(6);
});

it("returns all sorted rows, including matches beyond the former largest page", () => {
	const query = newConsoleInventoryQuery(origin, "demo");
	const names = Array.from({ length: 105 }, (_, index) => `app-${String(index).padStart(3, "0")}`);
	const result = readConsoleCollection(
		{ status: 200, body: { items: [...names].reverse().map(name => ({ name, namespace: "demo" })) } },
		query,
		{ namespace: "demo", tenant: "fixture" },
		signal,
	);
	expect(result.matched).toBe(105);
	expect(result.rows).toEqual(names.map(name => [name, "demo"]));
});
