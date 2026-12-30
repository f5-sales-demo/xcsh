import { expect, test } from "bun:test";
import { consoleInventoryRoutes, inventoryResourceType } from "../src/services/console-inventory";
import { hasInventoryResourceReader, readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { UDP_LOAD_BALANCER_COLLECTION_PATH } from "../src/services/transport-load-balancer-resource";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const route = consoleInventoryRoutes().find(
	entry => entry.reader?.kind === "collection" && entry.reader.path === UDP_LOAD_BALANCER_COLLECTION_PATH,
)!;
const namespace = "demo";
const name = "resolver-udp";
const tenantId = "immutable-tenant";
const origin = "https://example-corp.console.ves.volterra.io";
const secret = "hidden-reference";

test.each(["direct", "managed_support"] as const)("renders the exact UDP configuration in %s", async mode => {
	const managed = mode === "managed_support";
	const base = origin + (managed ? "/managed_tenant/example-corp" : "");
	const requests: { url: string; method?: string }[] = [];
	let status = 200;
	let returnedTenant = tenantId;
	let returnedName = name;
	const spec = {
		port_ranges: "53, 8900-8902",
		idle_timeout: 5000,
		hash_policy_choice_round_robin: {},
		domains: ["dns.example.com"],
		origin_pools_weights: [
			{ pool: { namespace: "shared", name: "dns-origin" }, weight: 2, priority: 1 },
			{ pool: { namespace: "shared", name: "wrong-tenant-origin", tenant: "foreign" }, weight: 3 },
		],
	};
	const client = new XCSHApiClient({
		apiUrl: base,
		apiToken: secret,
		...(managed && { delegatedTenant: { tenantId, routeName: "example-corp" } }),
		fetch: async (url, init) => {
			requests.push({ url: String(url), method: init?.method });
			return Response.json(
				{
					metadata: { kind: "udp_loadbalancer", name: returnedName, namespace },
					system_metadata: { tenant: returnedTenant },
					spec: { ...spec, write_only_secret: secret },
				},
				{ status },
			);
		},
	});
	const read = (signal = AbortSignal.timeout(2000)) =>
		readInventoryResourceDocument(
			client,
			route,
			name,
			{ namespace, tenantId, secrets: [secret] },
			new Map(),
			() => {},
			signal,
			{
				console: { base, mode, namespace },
				analyze: async analysis => {
					expect(analysis.resourceLabel).toBe("UDP Load Balancer");
					const input = JSON.stringify(analysis.prepare());
					expect(input).not.toContain(secret);
					expect(input).not.toContain("shared/dns-origin");
					expect(analysis.render('{"order":["unverified"]}')).toBe(analysis.fallback?.());
					return analysis.render('{"order":["hash","idle"]}');
				},
			},
		);
	expect(hasInventoryResourceReader(inventoryResourceType(route), route)).toBeTrue();
	const doc = await read();
	expect(requests).toEqual([
		{ method: "GET", url: `${base}/api/config/namespaces/demo/udp_loadbalancers/resolver-udp` },
	]);
	expect(doc?.markdown).toContain("| Listener | UDP |");
	expect(doc?.markdown).toContain("53, 8900");
	expect(doc?.markdown).toContain("| Idle timeout | 5000 ms |");
	expect(doc?.markdown).toContain("| Hash policy | Round Robin |");
	expect(doc?.markdown).toContain("| shared/dns-origin | 2 | 1 |");
	expect(doc?.markdown).not.toContain("wrong-tenant-origin");
	expect(doc?.markdown).not.toContain(secret);
	expect(doc?.markdown).toContain("Configuration coverage is partial.");
	const result = await doc?.analyze?.(AbortSignal.timeout(2000));
	expect(result).toContain("Configured hash policy is Round Robin.");
	expect(result).toContain("Configured idle timeout is 5000 ms.");
	returnedTenant = "other";
	await expect(read()).rejects.toThrow("mismatched");
	returnedTenant = tenantId;
	returnedName = "other";
	await expect(read()).rejects.toThrow("mismatched");
	status = 403;
	await expect(read()).rejects.toThrow("denied");
	status = 404;
	expect((await read())?.markdown).toContain("could not find this UDP load balancer.");
	const before = requests.length;
	await expect(read(AbortSignal.abort())).rejects.toThrow();
	expect(requests).toHaveLength(before);
});
