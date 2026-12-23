import { describe, expect, it } from "bun:test";
import { CertificateRepairs } from "../src/tools/certificate-repair";
import { namedHttpLoadBalancer } from "../src/tools/xcsh-api-certificate";

const target = namedHttpLoadBalancer("/api/config/namespaces/demo/http_loadbalancers/app")!;
const resource = () => ({
	metadata: { name: "app", namespace: "demo", labels: { owner: "qa" } },
	system_metadata: { uid: "lb-uid" },
	resource_version: "current",
	spec: {
		domains: ["app.example.test"],
		https_auto_cert: { port: 8443 },
		advertise_on_public_default_vip: {},
		routes: [],
		default_route_pools: [],
	},
});

function fixture() {
	let current = resource();
	let approval: { text: string; timestamp: number } | undefined;
	let timeout = false;
	let now = 1000;
	const calls: string[] = [];
	const repairs = new CertificateRepairs({
		tenant: "tenant.example.test",
		now: () => now,
		human: () => approval,
		request: async (path, _signal, payload, method) => {
			calls.push(`${method ?? "GET"} ${path}`);
			if (method === "PUT") {
				expect(payload).toMatchObject({ resource_version: "current", metadata: { labels: { owner: "qa" } } });
				const body = payload as ReturnType<typeof resource>;
				current = { ...current, spec: body.spec, resource_version: "next" };
				if (timeout) throw new Error("Timeout");
			}
			return { status: 200, body: current, requestId: crypto.randomUUID() };
		},
		verify: async () => ({ issuance: "pending", publicTls: "skipped" }),
	});
	return {
		repairs,
		calls,
		approve: (id: string, timestamp = now) => {
			approval = { text: `Approve certificate repair ${id}`, timestamp };
		},
		drift: () => {
			current.resource_version = "newer";
		},
		expire: () => {
			now += 16 * 60_000;
		},
		timeout: () => {
			timeout = true;
		},
	};
}

describe("XC certificate repairs", () => {
	it("requires fresh exact approval, applies once with the resource version, and verifies ambiguous dispatch by readback", async () => {
		const { repairs, calls, approve, timeout } = fixture();
		const proposal = await repairs.propose(target, { kind: "public_port", port: 443 });
		expect(proposal).toMatchObject({
			uid: "lb-uid",
			resourceVersion: "current",
			hostnames: ["app.example.test"],
			changes: [{ field: "spec.https_auto_cert.port", before: 8443, after: 443 }],
		});
		await expect(repairs.apply(proposal.id)).rejects.toThrow("human confirmation");
		approve(proposal.id, 999);
		await expect(repairs.apply(proposal.id)).rejects.toThrow("human confirmation");
		expect(calls).toEqual([`GET ${target.path}`]);
		approve(proposal.id);
		timeout();
		expect(await repairs.apply(proposal.id)).toMatchObject({
			configuration: "matching_configuration_observed",
			issuance: "pending",
			publicTls: "skipped",
		});
		expect(calls).toEqual([`GET ${target.path}`, `GET ${target.path}`, `PUT ${target.path}`, `GET ${target.path}`]);
		await expect(repairs.apply(proposal.id)).rejects.toThrow("already");
		expect(repairs.status(proposal.id)?.outcome?.configuration).toBe("matching_configuration_observed");
	});

	it("rejects resource drift and expiry before dispatch", async () => {
		const { repairs, calls, approve, drift, expire } = fixture();
		const stale = await repairs.propose(target, { kind: "public_port", port: 443 });
		approve(stale.id);
		drift();
		await expect(repairs.apply(stale.id)).rejects.toThrow("changed");
		const expired = await repairs.propose(target, { kind: "public_port", port: 443 });
		expire();
		approve(expired.id);
		await expect(repairs.apply(expired.id)).rejects.toThrow("expired");
		expect(calls.every(call => call.startsWith("GET "))).toBe(true);
	});
});
