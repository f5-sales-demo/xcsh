import { expect, test } from "bun:test";
import { type ResourceDocument, readOriginPoolChildren } from "../src/services/origin-pool-children";
import { XCSHApiClient } from "../src/services/xcsh-api-client";

const scope = { tenant: "example-tenant", namespace: "example-app", secrets: ["fixture-token"] };
const poolName = "example-pool";
const signal = new AbortController().signal;
const owner = { kind: "origin_pool", name: poolName, namespace: scope.namespace, uid: "example-pool-uid" };
const endpoint = {
	kind: "endpoint",
	name: "example-endpoint",
	namespace: scope.namespace,
	tenant: scope.tenant,
	uid: "example-endpoint-uid",
};
const childList = (name: string, uid: string, ownership = owner) => ({
	name,
	uid,
	namespace: scope.namespace,
	tenant: scope.tenant,
	owner_view: ownership,
});
const named = (name: string, uid: string, spec: object, status: unknown[] = [], ownership = owner) => ({
	metadata: { name, namespace: scope.namespace },
	system_metadata: { tenant: scope.tenant, uid, owner_view: ownership },
	spec,
	status,
});
const open = (page: ResourceDocument, index: number) => [...page.links.values()][index]!(signal);

function fixture({ denied = false, replaced = false, stale = true } = {}) {
	const gets: string[] = [];
	const client = new XCSHApiClient({
		apiUrl: "https://example.console.ves.volterra.io",
		apiToken: "fixture-token",
		async fetch(input, init) {
			expect(init?.method).toBe("GET");
			const path = new URL(String(input)).pathname.split("/").slice(5).join("/");
			gets.push(path);
			switch (path) {
				case "origin_pools/example-pool":
					return Response.json(named(poolName, owner.uid, {}));
				case "endpoints":
					return Response.json({
						items: [
							childList(endpoint.name, endpoint.uid),
							...(stale
								? [
										childList("example-old-endpoint", "example-old-uid", {
											...owner,
											uid: "example-replaced-uid",
										}),
									]
								: []),
							childList("example-other-endpoint", "example-other-uid", {
								...owner,
								name: "example-other",
								uid: "example-other-pool-uid",
							}),
							{
								...childList("example-foreign-endpoint", "example-foreign-uid", {
									...owner,
									uid: "example-foreign-pool-uid",
									namespace: "example-other",
								}),
								namespace: "example-other",
							},
						],
					});
				case "clusters":
					if (denied) return new Response(null, { status: 403 });
					return Response.json({ items: [childList("example-cluster", "example-cluster-uid")] });
				case "clusters/example-cluster":
					return Response.json(
						named("example-cluster", "example-cluster-uid", {
							endpoints: [{ ...endpoint, uid: "" }],
							loadbalancer_algorithm: "ROUND_ROBIN",
							connection_timeout: 2000,
						}),
					);
				case "endpoints/example-endpoint":
					return Response.json(
						named(
							endpoint.name,
							replaced ? "example-replaced-uid" : endpoint.uid,
							{ protocol: "TCP", port: 443, ip: "192.0.2.4" },
							[
								{
									metadata: { vtrp_stale: false },
									conditions: [{ type: "Operational", status: "Installed" }],
									ver_status: [
										{
											site: "example-site",
											health_status: { "example-check-uid": "HEALTH_UP" },
											discovered_ip: { ipv4: { addr: "192.0.2.4" } },
											discovered_port: 443,
											health_check_details: [
												{
													health_check: { name: "example-check" },
													health_status: "HEALTH_UP",
													health_status_failure_reason: "fixture-token",
												},
											],
										},
									],
								},
							],
						),
					);
				default:
					return new Response(null, { status: 404 });
			}
		},
	});
	return {
		gets,
		read: (check = () => {}) => readOriginPoolChildren(client, poolName, scope.namespace, scope, check, signal),
	};
}

test("opens verified children lazily and follows cluster endpoints and per-site status", async () => {
	const { gets, read } = fixture();
	const root = await read();
	expect(root.markdown).toContain("Child objects");
	expect(root.markdown).toContain(endpoint.name);
	expect(root.markdown).toContain("example-cluster");
	expect(root.markdown).not.toContain("example-other-endpoint");
	expect(root.markdown).not.toContain("example-old-endpoint");
	expect(root.markdown).toContain("Partial coverage");
	expect(gets).toEqual(["origin_pools/example-pool", "endpoints", "clusters"]);
	const cluster = await open(root, 1);
	expect(cluster.markdown).toContain("Configured endpoints");
	expect(cluster.markdown).toContain("2000 ms");
	expect(cluster.markdown).toContain("XC returned no status reports");
	const child = await open(cluster, 0);
	expect(child.markdown).toContain("192.0.2.4");
	expect(child.markdown).toContain("1 site report");
	expect(gets.at(-1)).toBe("endpoints/example-endpoint");
	const count = gets.length;
	const status = await open(child, 0);
	expect(status.markdown).toContain("example-site");
	expect(status.markdown).toContain("Operational Installed");
	expect(status.markdown).toContain("example-check");
	expect(status.markdown).not.toContain("fixture-token");
	expect(gets).toHaveLength(count);
});

test("preserves accessible children when a collection is denied and rejects replaced child identities", async () => {
	const root = await fixture({ denied: true, replaced: true }).read();
	expect(root.links.size).toBe(1);
	expect(root.markdown).toContain("XC could not read this collection");
	expect(root.markdown).not.toContain("No child objects returned");
	const child = await open(root, 0);
	expect(child.markdown).toContain("could not be verified");
	expect(child.markdown).not.toContain("192.0.2.4");
});

test("checks the original context before a nested GET", async () => {
	let current = true;
	const { gets, read } = fixture();
	const root = await read(() => {
		if (!current) throw new Error("context changed");
	});
	current = false;
	await expect(open(root, 0)).rejects.toThrow("context changed");
	expect(gets).toHaveLength(3);
});

test("ignores unrelated namespace rows while preserving the verified child", async () => {
	const root = await fixture({ stale: false }).read();
	expect(root.links.size).toBe(2);
	expect(root.markdown).not.toContain("example-foreign-endpoint");
	expect(root.markdown).not.toContain("Partial coverage");
});
