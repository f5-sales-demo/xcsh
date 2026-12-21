import { expect, test } from "bun:test";
import { ResourceClient } from "@f5-sales-demo/pi-resource-management";
import { auditInventory, planInventoryProbes } from "../src/services/tls-audit-inventory";
import { inventoryTlsIntent } from "../src/services/tls-audit-target";

test("distinguishes inventory, assessment, live scope, and continuation", () => {
	expect(inventoryTlsIntent("What HTTP load balancers are there in my current namespace?", false)).toBe("list");
	expect(inventoryTlsIntent("Which are PQC enabled?", true)).toBe("verify-all");
	expect(inventoryTlsIntent("Which are PQC enabled?", false)).toBeUndefined();
	expect(inventoryTlsIntent("Actually test the public HTTPS ones.", true)).toBe("verify-public");
	expect(inventoryTlsIntent("Which are PQC enabled? Do not test the public HTTPS ones.", true)).toBe("assess");
	expect(inventoryTlsIntent("Verify all HTTPS listeners from configuration only.", true)).toBe("assess");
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
				if (name === "tcp_loadbalancers") return { httpStatus: 200, body: { items: [] } };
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
	expect(planInventoryProbes(inventory, true).targets.map(target => target.endpoint)).toEqual([
		"https://auto.example.test:443",
	]);
	expect(reads.sort()).toEqual([
		"/api/config/namespaces/demo/http_loadbalancers",
		"/api/config/namespaces/demo/http_loadbalancers/auto",
		"/api/config/namespaces/demo/http_loadbalancers/custom",
		"/api/config/namespaces/demo/http_loadbalancers/missing",
		"/api/config/namespaces/demo/http_loadbalancers/plain",
		"/api/config/namespaces/demo/tcp_loadbalancers",
	]);
});

test("revalidates the scope, UID and revision before resuming", () => {
	const target = {
		name: "shop",
		endpoint: "https://shop.example.test:443",
		kind: "http_loadbalancer" as const,
		protocol: "https" as const,
		publicVip: true,
		revision: { uid: "shop-uid", version: "2" },
	};
	const inventory = {
		namespace: "demo",
		coverage: "observed" as const,
		gaps: [],
		entries: [{ name: "shop", listener: "https" as const, tls13: "permitted" as const, authorities: [target] }],
	};
	const previous = { publicOnly: false, targets: [], remaining: [target], gaps: [], scope: "selected" };
	expect(planInventoryProbes(inventory, false, previous, "selected").targets).toEqual([target]);
	expect(planInventoryProbes(inventory, false, previous, "other").targets).toEqual([]);
	previous.remaining = [{ ...target, revision: { ...target.revision, version: "1" } }];
	expect(planInventoryProbes(inventory, false, previous, "selected").gaps).toHaveLength(1);
});

test("a broad PQC question selects live verification for the configured listener scope", () => {
	expect(inventoryTlsIntent("which load balancers are PQC compliant", false)).toBe("verify-all");
	expect(inventoryTlsIntent("Which of those use hybrid TLS?", true)).toBe("verify-all");
	expect(inventoryTlsIntent("Which of them are PQC ready? Use configuration only.", true)).toBe("assess");
});
