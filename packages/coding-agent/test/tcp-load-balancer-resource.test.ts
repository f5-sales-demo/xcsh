import { expect, test } from "bun:test";
import { consoleInventoryRoutes, inventoryResourceType } from "../src/services/console-inventory";
import { hasInventoryResourceReader, readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { TCP_LOAD_BALANCER_COLLECTION_PATH } from "../src/services/origin-pool-inventory";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const namespace = "demo";
const name = "database-tcp";
const tenant = "example-corp";
const tenantId = "immutable-tenant";
const secret = "private-sentinel";
const origin = "https://example-corp.console.ves.volterra.io";
const path = "/api/config/namespaces/demo/tcp_loadbalancers/database-tcp";
const routes = consoleInventoryRoutes().filter(
	route => route.reader?.kind === "collection" && route.reader.path === TCP_LOAD_BALANCER_COLLECTION_PATH,
);
const bindings = routes.flatMap(route => route.reader!.modes.map(mode => [route.id, mode, route] as const));

test("covers each TCP route and mode", () => {
	expect(routes).toHaveLength(3);
	expect(bindings).toHaveLength(6);
});

test.each(bindings)("renders %s in %s using only the exact verified GET", async (_, mode, route) => {
	const managed = mode === "managed_support";
	const base = origin + (managed ? "/managed_tenant/example-corp" : "");
	const calls: [string, string | undefined][] = [];
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: secret,
		...(managed && { delegatedTenant: { tenantId, routeName: tenant } }),
		fetch: async (input, init) => {
			calls.push([String(input), init?.method]);
			return Response.json({
				metadata: { namespace, name, kind: "tcp_loadbalancer" },
				system_metadata: { tenant: tenantId },
				spec: {
					tls_tcp: { tls_parameters: { tls_config: { default_security: {} }, auth_token: secret } },
					listen_port: 8443,
					port_ranges: "8000-8010, 4443",
					domains: ["reports.example.com"],
					origin_pools_weights: [{ pool: { name: "db", namespace: "shared" }, weight: 4 }],
				},
			});
		},
	});
	expect(hasInventoryResourceReader(inventoryResourceType(route), route)).toBeTrue();
	const signal = AbortSignal.timeout(2000);
	const doc = await readInventoryResourceDocument(
		client,
		route,
		name,
		{ namespace, tenant, tenantId, secrets: [secret] },
		new Map(),
		() => {},
		signal,
		{
			console: { base, mode, namespace },
			analyze: async analysis => {
				expect(analysis.resourceLabel).toBe("TCP Load Balancer");
				const request = JSON.stringify(analysis.prepare());
				expect(request).not.toContain(secret);
				expect(request).not.toContain("reports.example.com");
				expect(request).not.toContain("shared/db");
				expect(analysis.render('{"order":["false"]}')).toBe(analysis.fallback?.());
				return analysis.render('{"order":["ports","tls"]}');
			},
		},
	);
	expect(calls).toEqual([[base + path, "GET"]]);
	expect(doc?.markdown).toContain("| Listener | TCP with TLS termination |");
	expect(doc?.markdown).toContain("| Port | 8443 |");
	expect(doc?.markdown).toContain("| Port ranges | 8000");
	expect(doc?.markdown).toContain("reports.example.com");
	expect(doc?.markdown).toContain("| TLS policy | High |");
	expect(doc?.markdown).toContain("| shared/db | 4 |");
	expect(doc?.markdown).not.toContain(secret);
	const result = await doc?.analyze?.(signal);
	expect(result).toContain("8443, 8000-8010, 4443");
	expect(result).toContain("Configured TLS policy is High.");
	expect(doc?.consoleLinks?.size).toBe(1);
	for (const destination of doc?.consoleLinks ?? []) {
		expect(destination).toStartWith(`${base}/web/`);
		expect(destination).toEndWith("/namespaces/demo/manage/load_balancers/tcp_loadbalancers");
		expect(doc?.markdown).toContain("Open the TCP Load Balancers collection in Console");
	}
});

test("keeps unknown listener and invalid backend references separate from reported ports", async () => {
	let status = 200;
	let scopedTenant = tenantId;
	let actualName = name;
	let calls = 0;
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: secret,
		fetch: async () => {
			calls++;
			return Response.json(
				{
					metadata: { namespace, name: actualName, tenant: scopedTenant, disable: true },
					spec: {
						listen_port: 443,
						origin_pools_weights: [{ pool: { name: "scope-mismatch", tenant: "foreign" }, weight: 1 }],
					},
				},
				{ status },
			);
		},
	});
	const open = (signal = AbortSignal.timeout(2000)) =>
		readInventoryResourceDocument(client, routes[0]!, name, { namespace, tenantId }, new Map(), () => {}, signal);
	const doc = await open();
	expect(doc?.markdown).toContain("| Configuration | Disabled |");
	expect(doc?.markdown).toContain("| Listener | Unreported |");
	expect(doc?.markdown).toContain("| Port | 443 |");
	expect(doc?.markdown).toContain("Configuration coverage is partial.");
	expect(doc?.markdown).not.toContain("scope-mismatch");
	scopedTenant = "foreign";
	await expect(open()).rejects.toThrow("mismatched");
	scopedTenant = tenantId;
	actualName = "other";
	await expect(open()).rejects.toThrow("mismatched");
	status = 403;
	await expect(open()).rejects.toThrow("denied");
	status = 404;
	expect((await open())?.markdown).toContain("could not find this TCP load balancer");
	const prior = calls;
	await expect(open(AbortSignal.abort())).rejects.toThrow();
	expect(calls).toBe(prior);
});
