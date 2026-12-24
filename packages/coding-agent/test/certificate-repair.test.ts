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

describe("staged HTTP to automatic HTTPS conversion", () => {
	it("keeps HTTP serving through staging, then requires verified TLS and a separately approved cutover", async () => {
		const collection = target.path.slice(0, target.path.lastIndexOf("/"));
		const replacement = "app-https";
		const replacementPath = `${collection}/${replacement}`;
		const original = resource();
		const { https_auto_cert: _auto, ...spec } = original.spec;
		const sources = new Map<string, Record<string, unknown>>([
			[target.path, { ...original, spec: { ...spec, http: { port: 80 } } }],
		]);
		const actions: string[] = [];
		let approval: string | undefined;
		let tls = false;
		let quotaFull = true;
		let hostnameConflict = true;
		const repairs = new CertificateRepairs({
			tenant: "tenant.example.test",
			now: () => 1000,
			human: () => (approval ? { text: approval, timestamp: 1000 } : undefined),
			checkCreateQuota: async () =>
				quotaFull
					? {
							outcome: "blocked",
							kind: "http_loadbalancer",
							observedUsage: 1,
							limit: 1,
							acceptedCreates: 0,
							projectedRemaining: 0,
							message: "Quota exhausted",
						}
					: { outcome: "unknown" },
			request: async (path, _signal, body, method) => {
				if (method === "POST") {
					expect(path).toBe(collection);
					actions.push("POST");
					if (hostnameConflict) return { status: 409, body: null, requestId: crypto.randomUUID() };
					const payload = body as ReturnType<typeof resource>;
					expect<unknown>(payload.spec.https_auto_cert).toEqual({ port: 443, http_redirect: false });
					sources.set(replacementPath, {
						...payload,
						system_metadata: { uid: "staged" },
						resource_version: "staged-version",
						spec: {
							...payload.spec,
							https_auto_cert: {
								...payload.spec.https_auto_cert,
								add_hsts: false,
								coalescing_options: null,
								connection_idle_timeout: 0,
								enable_path_normalize: {},
								header_transformation_type: null,
								http_protocol_options: null,
								no_mtls: {},
								tls_config: null,
							},
						},
					});
					throw new Error("Create response lost");
				}
				if (method === "DELETE") {
					expect(path).toBe(target.path);
					actions.push("DELETE");
					sources.delete(path);
					throw new Error("Delete response lost");
				}
				return {
					status: sources.has(path) ? 200 : 404,
					body: sources.get(path),
					requestId: crypto.randomUUID(),
				};
			},
			verify: async (named, uid) => {
				expect([named.path, uid]).toEqual([replacementPath, "staged"]);
				return { issuance: tls ? "issued" : "pending", publicTls: tls ? "verified" : "skipped" };
			},
		});
		const staging = { kind: "automatic_https" as const, port: 443, replacementName: replacement };
		const quotaProposal = await repairs.propose(target, staging);
		approval = quotaProposal.approval;
		await expect(repairs.apply(quotaProposal.id)).rejects.toThrow("Quota exhausted");
		expect(actions).toEqual([]);
		quotaFull = false;
		const rejected = await repairs.propose(target, staging);
		approval = rejected.approval;
		expect(await repairs.apply(rejected.id)).toMatchObject({ configuration: "rejected" });
		expect(sources.has(target.path)).toBe(true);
		expect(sources.has(replacementPath)).toBe(false);
		hostnameConflict = false;
		actions.length = 0;
		const stage = await repairs.propose(target, staging);
		expect(stage).toMatchObject({ strategy: "stage", replacementName: replacement });
		await expect(repairs.apply(stage.id)).rejects.toThrow("human confirmation");
		expect(actions).toEqual([]);
		approval = stage.approval;
		expect(await repairs.apply(stage.id)).toMatchObject({
			configuration: "matching_configuration_observed",
			issuance: "pending",
		});
		expect(sources.has(target.path)).toBe(true);
		const cutover = { kind: "cutover" as const, replacementName: replacement };
		await expect(repairs.propose(target, cutover)).rejects.toThrow("trusted TLS");
		tls = true;
		const staged = sources.get(replacementPath)!;
		const stagedSpec = staged.spec as ReturnType<typeof resource>["spec"];
		for (const drift of [
			{ https_auto_cert: { ...stagedSpec.https_auto_cert, http_redirect: true } },
			{ https_auto_cert: { ...stagedSpec.https_auto_cert, port: 8443 } },
			{ https_auto_cert: { ...stagedSpec.https_auto_cert, add_hsts: true } },
			{
				https_auto_cert: { ...stagedSpec.https_auto_cert, enable_path_normalize: null, disable_path_normalize: {} },
			},
			{ https_auto_cert: { ...stagedSpec.https_auto_cert, tls_config: { low_security: {} } } },
			{
				https_auto_cert: {
					...stagedSpec.https_auto_cert,
					no_mtls: null,
					use_mtls: { trusted_ca_url: "string:///ca" },
				},
			},
			{ domains: ["different.example.test"] },
			{ advertise_on_public_default_vip: null, do_not_advertise: {} },
			{
				routes: [
					{
						direct_response_route: {
							path: { path: "/ready" },
							http_method: "GET",
							route_direct_response: { response_code: 200, response_body_encoded: "string:///b2s=" },
						},
					},
				],
			},
		]) {
			sources.set(replacementPath, { ...staged, spec: { ...stagedSpec, ...drift } });
			await expect(repairs.propose(target, cutover), JSON.stringify(drift)).rejects.toThrow("does not match");
		}
		sources.set(replacementPath, staged);
		const preview = await repairs.propose(target, cutover);
		await expect(repairs.apply(preview.id)).rejects.toThrow("human confirmation");
		expect(actions).toEqual(["POST"]);
		approval = preview.approval;
		sources.set(replacementPath, {
			...staged,
			spec: { ...stagedSpec, https_auto_cert: { ...stagedSpec.https_auto_cert, http_redirect: true } },
		});
		await expect(repairs.apply(preview.id)).rejects.toThrow("configuration changed");
		expect(actions).toEqual(["POST"]);
		sources.set(replacementPath, staged);
		const versionBound = await repairs.propose(target, cutover);
		approval = versionBound.approval;
		sources.set(replacementPath, { ...sources.get(replacementPath), resource_version: "changed" });
		await expect(repairs.apply(versionBound.id)).rejects.toThrow("changed");
		expect(actions).toEqual(["POST"]);
		const current = await repairs.propose(target, cutover);
		approval = current.approval;
		expect(await repairs.apply(current.id)).toMatchObject({
			configuration: "matching_configuration_observed",
			issuance: "issued",
			publicTls: "verified",
		});
		expect(actions).toEqual(["POST", "DELETE"]);
		expect(sources.has(replacementPath)).toBe(true);
	});
});
