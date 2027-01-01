import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { QUOTA_USAGE_PATH } from "@f5-sales-demo/xcsh-f5-core";
import { DomainChallengePendingTool } from "../src/tools/domain-challenge-pending";
import { XcshApiTool } from "../src/tools/xcsh-api";

const endpoint = "/api/config/namespaces/demo-app/http_loadbalancers/demo";
const types = ["http", "https", "https_auto_cert"];
function payload(type: string) {
	return {
		metadata: { name: "demo", namespace: "demo-app" },
		spec: {
			[type]:
				type === "http"
					? { port: 80 }
					: { http_redirect: true, default_header: {}, tls_config: { default_security: {} }, no_mtls: {} },
		},
	};
}
function resource(type: string, uid = "old", version = "1"): any {
	const p = payload(type);
	return {
		...p,
		metadata: { ...p.metadata, labels: { team: "demo" } },
		system_metadata: { uid },
		resource_version: version,
		spec: { ...p.spec, domains: ["example.test"], advertise_on_public_default_vip: {}, state: "VIRTUAL_HOST_READY" },
	};
}
let nativeFetch: typeof fetch;
let directory: string;
let tool: XcshApiTool;
let certificate: DomainChallengePendingTool;
let human: { text: string; timestamp: number } | undefined;
const repairTarget = { namespace: "demo-app", name: "demo" } as const;

let current: any;
let methods: string[];
let failPost = false;
let postConflict = false;
let failDelete = false;
let concurrent = false;
let lostPost = false;
let readsFail = false;
let quotaUsage = 0;
beforeEach(async () => {
	nativeFetch = globalThis.fetch;
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "xcsh-replacement-"));
	methods = [];
	current = resource("http");
	failPost = false;
	failDelete = false;
	concurrent = false;
	lostPost = false;
	readsFail = false;
	quotaUsage = 0;
	human = undefined;
	postConflict = false;
	const session = {
		settings: {
			get: (k: string) =>
				k === "bash.environment"
					? {
							XCSH_API_URL: "https://example.test",
							XCSH_API_TOKEN: "private-test-token",
							XCSH_LOGIN_PROFILE: "demo-app",
						}
					: undefined,
		},
		getActiveHumanInput: () => human,
	} as any;
	tool = new XcshApiTool(session);
	certificate = new DomainChallengePendingTool(session);
	process.env.XCSH_REPLACEMENT_STATE_DIR = directory;
	globalThis.fetch = Object.assign(
		async (url: any, init: any) => {
			const method = init?.method ?? "GET";
			if (String(url).endsWith(QUOTA_USAGE_PATH)) {
				methods.push("QUOTA");
				return Response.json({
					objects: { http_loadbalancer: { usage: { current: quotaUsage }, limit: { maximum: 1 } } },
				});
			}
			if (!String(url).includes("http_loadbalancers")) return new Response("{}", { status: 200 });
			methods.push(method);
			if (method === "GET") {
				if (readsFail) return new Response("unavailable", { status: 503 });
				if (concurrent && methods.filter(m => m === "GET").length === 2) current = resource("http", "old", "2");
				return new Response(JSON.stringify(current ?? { code: 5 }), {
					status: current ? 200 : 404,
					headers: { "content-type": "application/json" },
				});
			}
			if (method === "PUT") {
				const body = JSON.parse(init.body);
				current.spec = body.resource_version ? body.spec : { ...current.spec, ...body.spec };
				if (body.resource_version) current.resource_version = "updated";
				return new Response("{}");
			}
			if (method === "DELETE") {
				if (failDelete) return new Response("denied", { status: 403 });
				current = null;
				return new Response("{}");
			}
			if (method === "POST") {
				if (postConflict) return Response.json({ message: "Hostname already claimed" }, { status: 409 });
				if (failPost)
					return new Response(JSON.stringify({ code: 3, message: "Invalid domain private-test-token" }), {
						status: 400,
					});
				const body = JSON.parse(init.body);
				current = {
					...body,
					system_metadata: { uid: "new" },
					resource_version: "1",
					spec: { ...body.spec, state: "VIRTUAL_HOST_READY" },
				};
				if (lostPost) {
					lostPost = false;
					throw new Error("response lost");
				}
				return new Response(JSON.stringify(current));
			}
			return new Response("{}");
		},
		{ preconnect: () => {} },
	) as typeof fetch;
});
afterEach(async () => {
	globalThis.fetch = nativeFetch;
	delete process.env.XCSH_REPLACEMENT_STATE_DIR;
	await fs.rm(directory, { recursive: true, force: true });
});
const invoke = (p: any) => tool.execute("test", { method: "PUT", path: endpoint, ...p });
describe("certificate repair replacement approvals", () => {
	const apply = (id: string) => tool.execute("test", { method: "PUT", certificateRepairProposalId: id });
	const approve = (text: string) => {
		human = { text, timestamp: Date.now() };
	};
	const proposeConversion = async () => {
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "automatic_https", port: 443, recreate: true },
		});
		expect(result.isError).toBeFalsy();
		const proposal = result.details?.repair;
		if (!proposal || !("approval" in proposal)) throw new Error(JSON.stringify(result));
		return proposal;
	};

	it("uses only the exact target and repair intent for a preview with extra action fields", async () => {
		current = resource("https_auto_cert");
		const preview = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "static_response", path: "/health", body: "ready", statusCode: 200 },
			jobId: "irrelevant-job",
			handoffId: "irrelevant-handoff",
			proposalId: "irrelevant-proposal",
			replacementId: "irrelevant-replacement",
			maxMinutes: 10,
		});
		expect(preview.isError).toBeUndefined();
		const details = preview.details?.repair;
		if (!details || !("approval" in details)) throw new Error(JSON.stringify(preview));
		expect(details.approval).toBe(`Approve certificate repair ${details.id}`);
		expect(methods).toEqual(["GET"]);
		const status = await certificate.execute("test", {
			action: "repair_status",
			proposalId: details.id,
			...repairTarget,
			jobId: "irrelevant-job",
			handoffId: "irrelevant-handoff",
			maxMinutes: 10,
		});
		expect(status.details?.repair).toMatchObject({ preview: { id: details.id }, state: "proposed" });
		expect(methods).toEqual(["GET"]);
	});

	it("applies an approved static response in place without changing the selected listener", async () => {
		current = resource("https_auto_cert");
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "static_response", path: "/health", body: "ready", statusCode: 200 },
		});
		expect(result.isError).toBeFalsy();
		const proposal = result.details?.repair;
		if (!proposal || !("approval" in proposal)) throw new Error(JSON.stringify(result));
		approve(proposal.approval);
		const applied = await apply(proposal.id);
		expect(applied.details?.certificateRepair?.configuration).toBe("saved");
		expect(current.spec.routes).toMatchObject([
			{
				direct_response_route: {
					path: { path: "/health" },
					route_direct_response: { response_code: 200, response_body_encoded: "string:///cmVhZHk=" },
				},
			},
		]);
		expect(methods.filter(method => method !== "GET")).toEqual(["PUT"]);
	});

	it("publishes an unadvertised listener through a conditional PUT", async () => {
		current = resource("https_auto_cert");
		current.spec.do_not_advertise = {};
		delete current.spec.advertise_on_public_default_vip;
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "publish" },
		});
		expect(result.isError).toBeFalsy();
		const proposal = result.details?.repair;
		if (!proposal || !("approval" in proposal)) throw new Error(JSON.stringify(result));
		approve(proposal.approval);
		const applied = await apply(proposal.id);
		expect(applied.details?.certificateRepair?.configuration).toBe("saved");
		expect(current.spec).toHaveProperty("advertise_on_public_default_vip");
		expect(current.spec).not.toHaveProperty("do_not_advertise");
		expect(methods.filter(method => method !== "GET")).toEqual(["PUT"]);
	});

	it("requires separate destructive approval and restores saved settings after a hostname conflict", async () => {
		const proposal = await proposeConversion();
		expect(proposal.impact).toContain("unconditional DELETE");
		approve(`Approve certificate repair ${proposal.id}`);
		expect((await apply(proposal.id)).isError).toBeTrue();
		expect(methods).toEqual(["GET"]);
		approve(proposal.approval);
		postConflict = true;
		const failed = await apply(proposal.id);
		expect(failed.details?.certificateRepair).toMatchObject({
			configuration: "replacement_pending",
			replacementId: proposal.id,
		});
		expect(current).toBeNull();
		expect((await fs.stat(path.join(directory, `${proposal.id}.original`))).mode & 0o777).toBe(0o600);
		const status = await certificate.execute("test", {
			action: "repair_status",
			...repairTarget,
			replacementId: proposal.id,
		});
		expect(status.details?.repair).toMatchObject({ stage: "creating" });
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "restore", replacementId: proposal.id },
		});
		const restore = result.details?.repair;
		if (!restore || !("approval" in restore)) throw new Error(JSON.stringify(result));
		expect((await apply(restore.id)).isError).toBeTrue();
		postConflict = false;
		approve(restore.approval);
		const restored = await apply(restore.id);
		expect(restored.details?.certificateRepair).toMatchObject({ configuration: "saved" });
		expect(current.spec).toMatchObject({ http: { port: 80 }, domains: ["example.test"] });
		expect(current.metadata.labels).toEqual({ team: "demo" });
		expect(methods.filter(method => ["DELETE", "POST"].includes(method))).toEqual(["DELETE", "POST", "POST"]);
		expect(await fs.readdir(directory)).toEqual([`${proposal.id}.json`]);
	});

	it("requires a fresh resume approval after quota blocks creation and reconciles a lost POST", async () => {
		const proposal = await proposeConversion();
		approve(proposal.approval);
		quotaUsage = 1;
		const failed = await apply(proposal.id);
		expect(failed.details?.certificateRepair).toMatchObject({
			configuration: "replacement_pending",
			replacementCode: "replacement_quota_blocked",
			replacementStage: "absent",
		});
		expect(methods.filter(method => ["DELETE", "POST"].includes(method))).toEqual(["DELETE"]);
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "resume", replacementId: proposal.id },
		});
		const resume = result.details?.repair;
		if (!resume || !("approval" in resume)) throw new Error(JSON.stringify(result));
		expect((await apply(resume.id)).isError).toBeTrue();
		approve(resume.approval);
		quotaUsage = 0;
		lostPost = true;
		const verified = await apply(resume.id);
		expect(verified.details?.certificateRepair).toMatchObject({
			configuration: "saved",
			replacementStage: "complete",
		});
		expect(methods.filter(method => ["DELETE", "POST"].includes(method))).toEqual(["DELETE", "POST"]);
		expect(current.spec).toMatchObject({ https_auto_cert: { port: 443 }, domains: ["example.test"] });
	});

	it("refuses to restore over a conflicting occupant", async () => {
		const proposal = await proposeConversion();
		approve(proposal.approval);
		postConflict = true;
		await apply(proposal.id);
		const result = await certificate.execute("test", {
			action: "propose_repair",
			...repairTarget,
			repair: { kind: "restore", replacementId: proposal.id },
		});
		const restore = result.details?.repair;
		if (!restore || !("approval" in restore)) throw new Error(JSON.stringify(result));
		approve(restore.approval);
		current = resource("http", "unexpected");
		const outcome = await apply(restore.id);
		expect(outcome.isError).toBeTrue();
		expect(methods.filter(method => ["DELETE", "POST"].includes(method))).toEqual(["DELETE", "POST"]);
		expect(current.system_metadata.uid).toBe("unexpected");
	});
});

describe("HTTP LB replacement safety", () => {
	it("blocks the replacement POST at full quota and resumes the same absent stage", async () => {
		quotaUsage = 1;
		const result = await invoke({ payload: payload("https"), onImmutableSelectionChange: "recreate" });
		expect(result.isError).toBeTrue();
		expect(result.details?.replacementStage).toBe("absent");
		expect(result.details?.replacementId).toBeString();
		expect(methods.filter(method => ["QUOTA", "DELETE", "POST"].includes(method))).toEqual(["DELETE", "QUOTA"]);
		quotaUsage = 0;
		const resumed = await invoke({
			payload: payload("https"),
			onImmutableSelectionChange: "recreate",
			replacementId: result.details?.replacementId,
		});
		expect(resumed.isError).toBeFalsy();
		expect(resumed.details?.createOutcome?.warnings).toEqual([expect.stringContaining("projected remaining 0")]);
		expect(methods.filter(method => ["QUOTA", "DELETE", "POST"].includes(method))).toEqual([
			"DELETE",
			"QUOTA",
			"QUOTA",
			"POST",
		]);
	});

	it("observes a committed POST after a lost response without duplicate create", async () => {
		lostPost = true;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).not.toBe(true);
		expect(methods.filter(m => m === "POST")).toHaveLength(1);
	});
	it("blocks mutation when the current GET fails", async () => {
		readsFail = true;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).toEqual(["GET"]);
	});
	it("blocks a mismatched resume ID before delete", async () => {
		const r = await invoke({
			payload: payload("https_auto_cert"),
			onImmutableSelectionChange: "recreate",
			replacementId: "../../outside",
		});
		expect(r.isError).toBe(true);
		expect(methods).toEqual([]);
	});
	it("blocks missing UID and version", async () => {
		delete current.system_metadata.uid;
		delete current.resource_version;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).not.toContain("DELETE");
	});
	it("validates target field types before deleting", async () => {
		const p = payload("http");
		current = resource("https");
		(p.spec as any).http = { port: "invalid" };
		const r = await invoke({ payload: p, onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).not.toContain("DELETE");
	});

	for (const from of types)
		for (const to of types)
			if (from !== to)
				it(`${from} to ${to} never PUTs`, async () => {
					current = resource(from);
					const result = await invoke({ payload: payload(to), onImmutableSelectionChange: "recreate" });
					expect(result.isError).not.toBe(true);
					expect(methods).toEqual(["GET", "GET", "DELETE", "GET", "QUOTA", "POST", "GET"]);
					expect(current.spec[to]).toBeDefined();
					expect(current.spec.domains).toEqual(["example.test"]);
					expect(current.metadata.labels).toEqual({ team: "demo" });
					expect(current.system_metadata.uid).toBe("new");
				});
	it("keeps same-type child edits on PUT", async () => {
		const result = await invoke({ payload: { ...payload("http"), spec: { http: { port: 8080 } } } });
		expect(result.details?.mutationReadback?.outcome).toBe("verified");
		expect(methods).toEqual(["GET", "PUT", "GET"]);
	});
	it("requires recreation from direct callers", async () => {
		const r = await invoke({ payload: payload("https_auto_cert") });
		expect(r.isError).toBe(true);
		expect(JSON.stringify(r)).toContain("replacement_required");
		expect(methods).toEqual(["GET"]);
	});
	for (const selection of [{}, { http: {}, https: {} }])
		it("rejects invalid selection without mutation", async () => {
			const r = await invoke({
				payload: { metadata: { name: "demo", namespace: "demo-app" }, spec: selection },
				onImmutableSelectionChange: "recreate",
			});
			expect(r.isError).toBe(true);
			expect(methods.every(m => m === "GET")).toBe(true);
		});
	it("rejects mismatched identity", async () => {
		const p = payload("https_auto_cert");
		p.metadata.name = "other";
		const r = await invoke({ payload: p, onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).not.toContain("DELETE");
	});
	it("rejects mismatched context before network", async () => {
		const r = await invoke({
			contextName: "wrong",
			payload: payload("https_auto_cert"),
			onImmutableSelectionChange: "recreate",
		});
		expect(r.isError).toBe(true);
		expect(methods).toEqual([]);
	});
	it("rejects concurrent changes before delete", async () => {
		concurrent = true;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).not.toContain("DELETE");
	});
	it("does not create after a failed DELETE", async () => {
		failDelete = true;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(methods).not.toContain("POST");
	});
	it("requires the pending ID instead of starting a new deletion", async () => {
		failPost = true;
		const first = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		failPost = false;
		const second = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(second.isError).toBe(true);
		expect(second.details?.replacementId).toBe(first.details?.replacementId);
		expect(methods.filter(m => m === "DELETE")).toHaveLength(1);
	});
	it("requires certificate readiness before reporting automatic HTTPS complete", async () => {
		const native = globalThis.fetch;
		globalThis.fetch = Object.assign(
			async (url: any, init: any) => {
				const r = await native(url, init);
				if (current?.system_metadata?.uid === "new")
					current.spec.auto_cert_info = { auto_cert_state: "DomainChallengePending" };
				return r;
			},
			{ preconnect: () => {} },
		) as typeof fetch;
		const result = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(result.isError).toBe(true);
		expect(result.details?.replacementStage).toBe("verifying");
	}, 15000);
	it("resumes a failed POST without another DELETE and masks secrets", async () => {
		failPost = true;
		const r = await invoke({ payload: payload("https_auto_cert"), onImmutableSelectionChange: "recreate" });
		expect(r.isError).toBe(true);
		expect(JSON.stringify(r)).not.toContain("private-test-token");
		const id = (r.details as any).replacementId;
		expect(id).toBeDefined();
		const files = await fs.readdir(directory);
		expect(files.filter(f => f.endsWith(".json"))).toHaveLength(1);
		const receipt = await fs.readFile(path.join(directory, `${id}.json`), "utf8");
		expect(receipt).not.toContain("private-test-token");
		expect(receipt).not.toContain("domains");
		failPost = false;
		const repaired = await invoke({
			payload: payload("https_auto_cert"),
			onImmutableSelectionChange: "recreate",
			replacementId: id,
		});
		expect(repaired.isError).not.toBe(true);
		expect(methods.filter(m => m === "DELETE")).toHaveLength(1);
	});
});
