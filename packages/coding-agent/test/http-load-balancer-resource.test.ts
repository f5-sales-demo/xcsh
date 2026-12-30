import { expect, test } from "bun:test";
import { consoleInventoryRoutes, inventoryCardRowName, inventoryResourceType } from "../src/services/console-inventory";
import { hasInventoryResourceReader, readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const name = "beacon";
const tenant = "example-corp";
const tenantId = "immutable-tenant";
const origin = "https://example-corp.console.ves.volterra.io";
const secret = "private-sentinel";
const spec = {
	https_auto_cert: { port: 8443, tls_config: { default_security: {} } },
	cert_state: "CertificateValid",
	auto_cert_info: { auto_cert_expiry: "2031-02-03T00:00:00Z" },
	domains: ["beacon.example.com"],
	default_route_pools: [{ pool: { name: "fallback", namespace: "shared", tenant } }],
	routes: [
		{
			simple_route: {
				match: [{ path: { prefix: "/ready" }, headers: [{ value: secret }] }],
				origin_pools: [{ pool: { name: "ready" } }],
			},
		},
		{ redirect_route: { host_redirect: secret } },
	],
	auth_token: secret,
};
const routes = consoleInventoryRoutes().filter(route => route.reader?.kind === "http-load-balancers");
const applicable = routes.flatMap(route => route.reader!.modes.map(mode => [route.id, mode, route] as const));

test("covers six HTTP inventory routes and both supported access modes", () => {
	expect(routes).toHaveLength(6);
	expect(applicable).toHaveLength(12);
});

test.each(applicable)("renders %s in %s from a scoped exact read", async (_, mode, route) => {
	const namespace = route.scope.kind === "fixed" ? route.scope.namespace : "demo";
	const managed = mode === "managed_support";
	const base = origin + (managed ? "/managed_tenant/example-corp" : "");
	const url = `${base}/api/config/namespaces/${namespace}/http_loadbalancers/${name}`;
	const requests: { input: string; method?: string }[] = [];
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: secret,
		...(managed && { delegatedTenant: { tenantId, routeName: tenant } }),
		fetch: async (input, init) => {
			requests.push({ input: String(input), method: init?.method });
			return Response.json({
				metadata: { name, namespace, kind: "http_loadbalancer" },
				system_metadata: { tenant: tenantId },
				spec,
			});
		},
	});
	expect(hasInventoryResourceReader(inventoryResourceType(route), route)).toBeTrue();
	const document = await readInventoryResourceDocument(
		client,
		route,
		name,
		{ namespace, tenant, tenantId, secrets: [secret] },
		new Map(),
		() => {},
		AbortSignal.timeout(2000),
		{
			console: { base, namespace, mode },
			analyze: async analysis => {
				const input = JSON.stringify(analysis.prepare());
				expect(input).toContain("Configured listener");
				expect(input).not.toContain(secret);
				expect(input).not.toContain("beacon.example.com");
				expect(input).not.toContain(origin);
				expect(analysis.render('{"order":["unknown"]}')).toBe(analysis.fallback?.());
				expect(analysis.render("invented claims")).toBe(analysis.fallback?.());
				return analysis.render('{"order":["origins","listener","certificate"]}');
			},
		},
	);
	expect(requests).toEqual([{ input: url, method: "GET" }]);
	expect(document?.markdown).toContain("| Listener | HTTPS with automatic certificate |");
	expect(document?.markdown).toContain("| Port | 8443 |");
	expect(document?.markdown).toContain("beacon.example.com");
	expect(document?.markdown).toContain("| TLS policy | High |");
	expect(document?.markdown).toContain("| Certificate status | Certificate Valid |");
	expect(document?.markdown).toContain("2031-02-03T00:00:00Z");
	expect(document?.markdown).toContain(`| 1 | Route to origins | /ready | ${namespace}/ready |`);
	expect(document?.markdown).toContain("shared/fallback");
	expect(document?.markdown).not.toContain(secret);
	expect(document?.consoleLinks?.size).toBe(1);
	const [destination] = document!.consoleLinks!;
	expect(destination).toStartWith(`${base}/web/workspaces/`);
	expect(destination).toContain(`name=beacon;namespace=${namespace};objectType=http_loadbalancer`);
	const summary = await document?.analyze?.(AbortSignal.timeout(2000));
	expect(summary?.split("\n")[0]).toBe("- 2 distinct origin pool references were verified in the configuration.");
	expect(summary).toContain("HTTPS with automatic certificate on port 8443");
});

test("shows coverage limits and rejects unrelated or inaccessible objects", async () => {
	const route = routes.find(candidate => candidate.scope.kind === "namespace")!;
	const namespace = "demo";
	let status = 200;
	let objectTenant = tenantId;
	let objectKind = "http_loadbalancer";
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: secret,
		fetch: async () =>
			Response.json(
				{
					metadata: { name, namespace, kind: objectKind },
					system_metadata: { tenant: objectTenant },
					spec: {
						routes: [{ custom_route_object: { route_ref: { name: "attested-route" } } }],
						default_route_pools: [{ pool: { name: "foreign-pool", tenant: "other" } }],
					},
				},
				{ status },
			),
	});
	const open = () =>
		readInventoryResourceDocument(
			client,
			route,
			name,
			{ namespace, tenantId },
			new Map(),
			() => {},
			AbortSignal.timeout(2000),
		);
	const document = await open();
	expect(document?.markdown).toContain("demo/attested-route");
	expect(document?.markdown).toContain("Configuration coverage is partial.");
	expect(document?.markdown).not.toContain("foreign-pool");
	objectTenant = "Foreign";
	await expect(open()).rejects.toThrow("mismatched named inventory object");
	objectTenant = tenantId;
	objectKind = "origin_pool";
	await expect(open()).rejects.toThrow("identity");
	status = 403;
	await expect(open()).rejects.toThrow("denied");
	status = 404;
	expect(await open()).toEqual({ markdown: "## demo/beacon\n\nXC could not find this HTTP load balancer." });
});

test("never opens a cancelled or changed resource", async () => {
	const route = routes.find(candidate => candidate.scope.kind === "namespace")!;
	const controller = new AbortController();
	let requests = 0;
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: secret,
		fetch: async () => {
			requests++;
			controller.abort();
			return Response.json({ metadata: { name, namespace: "demo" }, spec });
		},
	});
	const open = (signal: AbortSignal) =>
		readInventoryResourceDocument(client, route, name, { namespace: "demo" }, new Map(), () => {}, signal);
	await expect(open(AbortSignal.abort())).rejects.toThrow();
	expect(requests).toBe(0);
	await expect(open(controller.signal)).rejects.toThrow();
	expect(requests).toBe(1);
});

test("resolves the same HTTP inventory name from persisted metadata columns", () => {
	const row = {
		query: { columns: ["metadata.namespace", "metadata.name"] },
		rows: [["demo", name]],
	} as Parameters<typeof inventoryCardRowName>[0];
	expect(inventoryCardRowName(row, 0)).toBe(name);
	expect(inventoryCardRowName(row, 1)).toBeUndefined();
});
