import { expect, test } from "bun:test";
import { InventoryCardComponent } from "../src/modes/components/inventory-card";
import { initTheme } from "../src/modes/theme/theme";
import { inventoryQueryForOptions, originPoolRoutes, readConsoleCollection } from "../src/services/console-inventory";
import { consoleInventoryIntent } from "../src/services/console-inventory-intent";
import {
	mayClassifyOriginPools,
	originPoolIntent,
	prepareClassifiedOriginPool,
} from "../src/services/origin-pool-intent";
import { readOriginPoolInventory, readOriginPoolRelationships } from "../src/services/origin-pool-inventory-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";
import { parseInventoryPath } from "../src/slash-commands/inventory-navigation";

const waap = originPoolRoutes.find(route => route.workspace === "web-app-and-api-protection")!;
const apps = originPoolRoutes.find(route => route.workspace === "distributed-apps")!;
const scope = { namespace: "demo", tenant: "example-tenant" };
const signal = new AbortController().signal;
const query = inventoryQueryForOptions(waap, { namespace: "demo" });
const noCheck = () => {};

test("preserves a grounded workspace, flags, and relationship direction in both entry points", () => {
	expect(consoleInventoryIntent("Show origin pools", undefined, apps.id)).toMatchObject({
		query: { routeId: apps.id, namespaceScope: "selected" },
	});
	expect(consoleInventoryIntent("Show origin pool waap", undefined, apps.id)).toMatchObject({
		query: { routeId: apps.id, filters: { exactName: "waap" } },
	});
	expect(
		originPoolIntent("Show the origin pools in WAAP workspace in namespace demo with port 443 and TLS enabled"),
	).toMatchObject({
		query: { routeId: waap.id, namespace: "demo", namespaceScope: "explicit", filters: { port: 443, tls: true } },
	});
	expect(originPoolIntent("Show origin pools for TCP load balancer example-lb")).toMatchObject({
		query: { originPoolRelationship: { kind: "forward", loadBalancer: "tcp", name: "example-lb" } },
	});
	expect(originPoolIntent("Which HTTP load balancers use origin pool sample across all namespaces?")).toMatchObject({
		query: {
			namespaceScope: "all",
			filters: { exactName: "sample" },
			originPoolRelationship: { kind: "reverse", loadBalancer: "http" },
		},
	});
	expect(originPoolIntent("Compare origin pools with port 443")).toBeUndefined();
	expect(originPoolIntent("Enable TLS on origin pool sample")).toBeUndefined();
	expect(originPoolIntent("Show health for origin pools")).toBeUndefined();
	const base = "waap load-balancers origin-pools";
	expect(
		parseInventoryPath(
			`${base} --name sample --filter name=amp --filter enabled=false --show-load-balancers all --namespace demo`,
		),
	).toMatchObject({
		namespace: "demo",
		filters: { exactName: "sample", name: "amp", enabled: false },
		originPoolRelationship: { kind: "reverse", loadBalancer: "all" },
	});
	for (const flags of [
		"--filter port=65536",
		"--filter port=80 --filter port=443",
		"--filter region=us",
		"--show-load-balancers tcp",
		"--for-load-balancer tcp:../pools",
		"--namespace demo --all-namespaces",
	])
		expect(parseInventoryPath(`${base} ${flags}`)).toBeUndefined();
});

test("leaves an empty-namespace condition to the ordinary API workflow", () => {
	expect(mayClassifyOriginPools("List origin pools in the empty namespace demo.")).toBeFalse();
	expect(mayClassifyOriginPools("List origin pools in namespace demo.")).toBeTrue();
});

test("accepts an unfamiliar read phrasing only when its complete subject grounds the classifier output", () => {
	const raw = JSON.stringify({ action: "list", subject: "the origin pools with port 443" });
	const question = "Could you fetch all the origin pools with port 443?";
	const scoped = JSON.stringify({ action: "list", subject: "the origin pools in namespace example-demo" });
	expect(
		prepareClassifiedOriginPool(
			`\`\`\`json\n${scoped}\n\`\`\``,
			"Could you fetch the origin pools in namespace example-demo?",
		),
	).toMatchObject({
		kind: "origin-pool",
		query: { namespace: "example-demo", namespaceScope: "explicit" },
	});
	expect(prepareClassifiedOriginPool(raw, question)).toMatchObject({
		kind: "origin-pool",
		query: { namespaceScope: "all", filters: { port: 443 } },
	});
	expect(prepareClassifiedOriginPool(raw, "Could you fetch all the origin pools with port 8443?")?.kind).toBe(
		"clarify",
	);
	expect(prepareClassifiedOriginPool(raw, "Could you fetch all the origin pools with port 443 or 80?")?.kind).toBe(
		"clarify",
	);
	expect(
		prepareClassifiedOriginPool(
			raw,
			"Could you fetch all the origin pools with port 443 in namespace demo and elsewhere?",
		)?.kind,
	).toBe("clarify");
});

const spec = { origin_servers: [{ public_name: { dns_name: "example.test" } }], port: 443, use_tls: {} };
const pool = (namespace: string, name = "sample") => ({
	metadata: { namespace, name, description: "Fixture pool" },
	spec,
});
const ref = (namespace: string, tenant = "example-tenant") => ({ pool: { name: "sample", namespace, tenant } });

test("projects the five columns and evaluates all filters without guessing incomplete values", async () => {
	const result = readConsoleCollection(
		{
			status: 200,
			body: {
				items: [
					{ name: "sample", get_spec: spec },
					{ name: "sample-wrong-port", get_spec: { ...spec, port: 80 } },
					{ name: "sample-disabled", disabled: true, get_spec: spec },
					{ name: "sample-unknown-tls", get_spec: { origin_servers: [], port: 443 } },
				],
			},
		},
		{ ...query, filters: { port: 443, tls: true, enabled: true, name: "sample" } },
		scope,
		signal,
	);
	expect(query.columns.slice(0, 5)).toEqual(["name", "originServers", "port", "tls", "description"]);
	expect(result.rows.map(row => row.slice(0, 5))).toEqual([["sample", "1", "443", "Enabled", null]]);
	expect(result).toMatchObject({ incomplete: true, unclassified: 1, matched: 1, examined: 4 });
	await initTheme();
	const card = new InventoryCardComponent({
		...result,
		query,
		version: 1,
		id: "fixture",
		scope: "fixture",
		title: "Origin Pools",
		breadcrumbs: [],
		tenant: scope.tenant,
	});
	for (const width of [120, 60]) {
		const table = Bun.stripANSI(card.render(width).join("\n"));
		for (const column of ["Name", "Origin Servers", "Port", "TLS"]) expect(table).toContain(column);
		expect(table).not.toContain("Description");
		expect(card.resourceLinks[0]?.target).toMatchObject({ namespace: "demo", name: "sample" });
		expect(card.rowDisclosures).toHaveLength(1);
	}
});

test("shows Description only when every visible row in a default Origin Pools group has one", async () => {
	await initTheme();
	const base = readConsoleCollection(
		{
			status: 200,
			body: {
				items: [
					{ ...pool("demo", "sample-a"), get_spec: spec },
					{ ...pool("demo", "sample-b"), get_spec: spec },
				],
			},
		},
		query,
		scope,
		signal,
	);
	const card = {
		...base,
		query,
		version: 1 as const,
		id: "descriptions",
		scope: "fixture",
		title: "Origin Pools",
		breadcrumbs: [],
		tenant: scope.tenant,
	};
	const withDescriptions = base.rows;
	const withBlankDescription = withDescriptions.map((row, index) =>
		index ? [...row.slice(0, 4), "   ", ...row.slice(5)] : row,
	);
	const withEmptyOptionalColumns = withBlankDescription.map(row => [row[0]!, null, ...row.slice(2)]);
	for (const width of [120, 60]) {
		const render = (value: typeof card) => Bun.stripANSI(new InventoryCardComponent(value).render(width).join("\n"));
		expect(render(card)).toContain("Description");
		const mixed = { ...card, rows: withBlankDescription };
		expect(render(mixed)).not.toContain("Description");
		expect(render({ ...card, rows: withEmptyOptionalColumns })).not.toMatch(/Origin\s+Servers/);
		expect(render({ ...mixed, query: { ...query, customColumns: true } })).toContain("Description");
	}
});

test("reads an exact pool and resolves verified HTTP and TCP references across namespaces", async () => {
	const paths: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: "https://example.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input, init) {
			expect(init?.method).toBe("GET");
			const path = new URL(String(input)).pathname;
			paths.push(path);
			switch (path) {
				case "/api/web/namespaces/example-other":
					return Response.json({ metadata: { name: "example-other" } });
				case "/api/config/namespaces/demo/http_loadbalancers/lb":
					return Response.json({
						metadata: { namespace: "demo", name: "lb" },
						spec: {
							default_route_pools: [ref("demo")],
							routes: [{ simple_route: { origin_pools: [ref("example-other"), ref("example-other")] } }],
						},
					});
				case "/api/config/namespaces/demo/tcp_loadbalancers/lb":
					return Response.json({
						metadata: { namespace: "demo", name: "lb" },
						spec: {
							origin_pools_weights: [ref("demo"), ref("example-other", "outside-tenant")],
							origin_pools: [],
						},
					});
				case "/api/config/namespaces/demo/origin_pools/sample":
					return Response.json(pool("demo"));
				case "/api/config/namespaces/example-other/origin_pools/sample":
					return Response.json(pool("example-other"));
				default:
					return new Response(null, { status: 404 });
			}
		},
	});
	expect(
		(
			await readOriginPoolInventory(client, waap, { ...query, filters: { exactName: "sample" } }, scope, signal)
		).rows.map(row => row.slice(0, 5)),
	).toEqual([["sample", "1", "443", "Enabled", "Fixture pool"]]);
	expect(paths).toEqual(["/api/config/namespaces/demo/origin_pools/sample"]);
	const forward = (loadBalancer: "http" | "tcp") =>
		readOriginPoolRelationships(
			client,
			{ ...query, originPoolRelationship: { kind: "forward", loadBalancer, name: "lb" } },
			scope,
			noCheck,
			signal,
		);
	expect(await forward("http")).toMatchObject({
		matched: 2,
		rowNamespaces: ["demo", "example-other"],
		incomplete: false,
	});
	expect(await forward("tcp")).toMatchObject({ matched: 1, rowNamespaces: ["demo"], incomplete: true });
});

test("finds reverse relationships by namespace, uses named TCP fallback, and marks a denied collection as partial", async () => {
	const paths: string[] = [];
	let deny = false;
	const client = new XCSHApiClient({
		apiUrl: "https://example.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input) {
			const url = new URL(String(input));
			const path = url.pathname;
			paths.push(path + url.search);
			if (path === "/api/web/namespaces")
				return Response.json({ items: [{ name: "demo" }, { name: "example-other" }] });
			if (path.endsWith("/origin_pools/sample"))
				return Response.json(pool(path.includes("/demo/") ? "demo" : "example-other"));
			if (path.endsWith("/example-other/http_loadbalancers") && deny) return new Response(null, { status: 403 });
			if (path.endsWith("/demo/http_loadbalancers"))
				return Response.json({
					items: [{ name: "http-lb", get_spec: { default_route_pools: [ref("example-other")] } }],
				});
			if (path.endsWith("/example-other/tcp_loadbalancers"))
				return Response.json({ items: [{ name: "tcp-lb", get_spec: { listen_port: 443 } }] });
			if (path.endsWith("/example-other/tcp_loadbalancers/tcp-lb"))
				return Response.json({
					metadata: { namespace: "example-other", name: "tcp-lb" },
					spec: { origin_pools_weights: [ref("demo")], origin_pools: [] },
				});
			return Response.json({ items: [] });
		},
	});
	const reverse = inventoryQueryForOptions(waap, {
		allNamespaces: true,
		filters: { exactName: "sample" },
		originPoolRelationship: { kind: "reverse", loadBalancer: "all" },
	});
	const result = await readOriginPoolRelationships(client, reverse, scope, noCheck, signal);
	expect(result).toMatchObject({ matched: 2, incomplete: false });
	const table = Object.fromEntries(
		result.rowNamespaces!.map((namespace, index) => [namespace, result.rows[index]!.slice(5, 7)]),
	);
	expect(table).toEqual({ demo: ["None", "example-other/tcp-lb"], "example-other": ["demo/http-lb", "None"] });
	expect(paths).toContain("/api/config/namespaces/example-other/tcp_loadbalancers?report_fields=get_spec");
	expect(paths).toContain("/api/config/namespaces/example-other/tcp_loadbalancers/tcp-lb");
	deny = true;
	const partial = await readOriginPoolRelationships(client, reverse, scope, noCheck, signal);
	expect(partial).toMatchObject({ matched: 2, incomplete: true, namespaceFailures: 1 });
	expect(partial.rows[partial.rowNamespaces!.indexOf("demo")]!.slice(5, 7)).toEqual([null, "example-other/tcp-lb"]);
});
