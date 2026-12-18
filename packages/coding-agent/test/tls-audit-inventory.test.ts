import { expect, test } from "bun:test";
import { ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { auditInventory, planInventoryProbes } from "../src/services/tls-audit-inventory";
import { inventoryTlsIntent } from "../src/services/tls-audit-target";

test("distinguishes inventory, assessment, live scope, and continuation", () => {
	expect(inventoryTlsIntent("What HTTP load balancers are there in my current namespace?", false)).toBe("list");
	expect(inventoryTlsIntent("Which are PQC enabled?", true)).toBe("assess");
	expect(inventoryTlsIntent("Which are PQC enabled?", false)).toBeUndefined();
	expect(inventoryTlsIntent("Actually test the public HTTPS ones.", true)).toBe("verify-public");
	expect(inventoryTlsIntent("Which are PQC enabled? Do not test the public HTTPS ones.", true)).toBe("assess");
	expect(inventoryTlsIntent("Verify all HTTPS listeners from configuration only.", true)).toBeUndefined();
	expect(inventoryTlsIntent("What's left?", true)).toBe("remaining");
	expect(inventoryTlsIntent("Delete all of the HTTP load balancers.", true)).toBeUndefined();
});

test("reads inventory scope and classifies authenticated listener policy", async () => {
	const reads: string[] = [];
	const specs: Record<string, object> = {
		auto: { https_auto_cert: {}, advertise_on_public_default_vip: {}, domains: ["auto.example.test"] },
		custom: {
			https_auto_cert: { tls_config: { custom_security: { min_version: "TLSv1_2", max_version: "TLSv1_2" } } },
		},
		plain: { http: {} },
	};
	const client = new ResourceClient({
		apiUrl: "https://tenant.example.test",
		apiToken: "token",
		namespace: "demo",
		transport: {
			async request(req) {
				expect(req.method).toBe("GET");
				const path = new URL(req.url).pathname;
				reads.push(path);
				const name = path.split("/").at(-1)!;
				if (name === "http_loadbalancers") {
					return {
						httpStatus: 200,
						body: { items: [...Object.keys(specs), "missing"].map(name => ({ name, namespace: "demo" })) },
					};
				}
				if (!specs[name]) return { httpStatus: 404, body: {} };
				return { httpStatus: 200, body: { metadata: { name, namespace: "demo" }, spec: specs[name] } };
			},
		},
	});
	const inventory = await auditInventory(client, "demo", new AbortController().signal);
	expect(inventory.coverage).toBe("partial");
	expect(inventory.entries.map(({ name, listener, tls13 }) => [name, listener, tls13])).toEqual([
		["auto", "https_auto_cert", "permitted"],
		["custom", "https_auto_cert", "excluded"],
		["missing", "unknown", "unknown"],
		["plain", "http", "excluded"],
	]);
	expect(planInventoryProbes(inventory, true).targets).toEqual([
		{ name: "auto", endpoint: "https://auto.example.test" },
	]);
	expect(reads.every(path => path.startsWith("/api/config/namespaces/demo/http_loadbalancers"))).toBe(true);
});

test("bounds batches and invalidates changed or removed endpoints", () => {
	const entries = Array.from({ length: 12 }, (_, i) => ({
		name: `lb-${i}`,
		listener: "https" as const,
		tls13: "permitted" as const,
		publicVip: true,
		endpoint: `https://lb-${i}.example.test`,
	}));
	const inventory = { namespace: "demo", coverage: "observed" as const, entries, gaps: [] };
	const initial = planInventoryProbes(inventory, true);
	expect(initial.targets).toHaveLength(10);
	expect(initial.remaining).toHaveLength(2);
	entries[10]!.endpoint = "https://different.example.test";
	const next = planInventoryProbes(inventory, true, initial.remaining);
	expect(next.targets.map(target => target.name)).toEqual(["lb-11"]);
	expect(next.gaps).toHaveLength(1);
});
