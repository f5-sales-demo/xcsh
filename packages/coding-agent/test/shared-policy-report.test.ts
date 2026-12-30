import { expect, test } from "bun:test";
import { consoleInventoryRoute } from "../src/services/console-inventory";
import { readInventoryResourceDocument } from "../src/services/inventory-resource-read";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const tenant = "example-corp";
const namespace = "shared";
const origin = "https://example-corp.console.ves.volterra.io";
const objectName = "fixture-policy";
const secret = "test-secret-value";
const scope = { namespace, tenant, secrets: [secret] };
const signal = new AbortController().signal;

test.each([
	[
		"route-e521c09381196309ce20",
		{
			endpoint: { label_selector: {} },
			rules: { ingress_rules: [{ action: "DENY", all_tcp_traffic: {} }], egress_rules: [{ action: "ALLOW" }] },
		},
		[
			"| Endpoint selection | Label selector |",
			"Ordered ingress rules",
			"| — | DENY | TCP |",
			"Ordered egress rules",
		],
	],
	[
		"route-bffaede43f50de318018",
		{
			action: "ALLOW",
			protocol: "TCP",
			ports: ["443", "8080-8090", "70000"],
			ip_prefix_set: {
				ref: [
					{ name: "private-addresses", namespace, tenant },
					{ name: "foreign-addresses", namespace, tenant: "other" },
				],
			},
		},
		["| Protocol | TCP |", "| 8080-8090 |", "shared/private-addresses", "Unavailable"],
	],
	[
		"route-3fecd49e035e7b4f2159",
		{ action: "DENY", client_name: secret },
		["| Action | DENY |", "| Client match | Explicit client name |"],
	],
	[
		"route-1d803ba1669596ef521a",
		{
			action: "ALLOW",
			http_method: { methods: ["GET", "PATCH"] },
			path: { exact_values: [secret] },
			headers: [{ name: "authorization", exact_value: secret }],
			log_rule_evaluation: false,
		},
		[
			"Configured HTTP methods",
			"| PATCH |",
			"| Rule evaluation logging | Disabled |",
			"| Path matching | Configured |",
		],
	],
] as const)("reads and summarizes scoped policy route %s", async (id, spec, markers) => {
	const route = consoleInventoryRoute(id)!;
	if (route.reader?.kind !== "collection" || !route.reader.detail) throw new Error("Missing named policy route");
	const path = `${route.reader.path.replace("{namespace}", namespace)}/${objectName}`;
	const fetches: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: origin,
		apiToken: secret,
		fetch: async (input, options) => {
			expect(options?.method).toBe("GET");
			fetches.push(new URL(String(input)).pathname);
			return Response.json({ metadata: { name: objectName, namespace }, tenant, spec });
		},
	});
	const used = await readInventoryResourceDocument(client, route, objectName, scope, new Map(), () => {}, signal, {
		console: { base: origin, mode: "direct", namespace },
		analyze: async analysis => {
			const content = JSON.stringify(analysis.prepare());
			expect(content).not.toContain(secret);
			expect(content).not.toContain("private-addresses");
			return analysis.render('{"order":["setting1"]}');
		},
	});
	expect(fetches).toEqual([path]);
	for (const marker of markers) expect(used?.markdown).toContain(marker);
	for (const omitted of [secret, "70000", "foreign-addresses"]) expect(used?.markdown).not.toContain(omitted);
	expect(used?.consoleLinks?.size).toBe(1);
	expect(await used?.analyze?.(signal)).toContain("named object");
});
