import { describe, expect, it, spyOn } from "bun:test";
import { AsyncJobManager } from "../src/async";
import { CertificateDns } from "../src/services/certificate-dns";
import type { DnsAnswer, DnsReply, DnsType } from "../src/services/certificate-dns-wire";
import { captureNextContextExecution } from "../src/services/context-execution";
import {
	type CertificateDependencies,
	type CertificateRequest,
	type CertificateResult,
	CertificateWorkflow,
	certificateWorkflow,
} from "../src/tools/certificate-workflow";
import { DomainChallengePendingTool } from "../src/tools/domain-challenge-pending";
import type { ToolSession } from "../src/tools/index";
import { namedHttpLoadBalancer, observeCertificate } from "../src/tools/xcsh-api-certificate";

const host = "app.example.test";
const owner = `_acme-challenge.${host}`;
const target = namedHttpLoadBalancer("/api/config/namespaces/demo/http_loadbalancers/app")!;
const zonePath = "/api/config/dns/namespaces/system/dns_zones/example.test";
const groupPath = `${zonePath}/rrsets/validation`;
const rrsetPath = `${groupPath}/_acme-challenge.app/TXT`;
const challenge = { type: "TXT", name: owner, value: "xc-thumbprint" };
const state = (value = "AutoCertStarted", uid = "lb-uid", records: unknown[] = []) => ({
	metadata: { name: "app", namespace: "demo" },
	system_metadata: { uid },
	spec: {
		domains: [host],
		https_auto_cert: {},
		advertise_on_public_default_vip: {},
		auto_cert_info: { auto_cert_state: value, dns_records: records },
	},
});

const response = (status: number, body: unknown = null, retryAfter?: string) => ({
	status,
	body,
	requestId: crypto.randomUUID(),
	retryAfter,
});

function harness(deps: CertificateDependencies) {
	let clock = 0;
	let sessionId = "session";
	const completions: string[] = [];
	const manager = new AsyncJobManager({
		onJobComplete: (_, text) => {
			completions.push(text);
		},
	});
	const session = {
		settings: {
			get: (key: string) =>
				key === "bash.environment"
					? { XCSH_API_URL: "https://tenant.example.test", XCSH_API_TOKEN: "synthetic" }
					: undefined,
		},
		getSessionId: () => sessionId,
		certificateJobManager: manager,
	} as unknown as ToolSession;
	const workflow = new CertificateWorkflow(session, {
		now: () => clock,
		wallNow: () => 1_000_000 + clock,
		sleep: async ms => {
			clock += ms;
		},
		...deps,
	});
	const snapshot = captureNextContextExecution(session.settings);
	function handoff() {
		const resource = state();
		return workflow.handoff(snapshot, target, observeCertificate(target, resource)!, resource)!;
	}
	return {
		workflow,
		snapshot,
		manager,
		session,
		completions,
		handoff,
		switchSession: () => {
			sessionId = "other";
		},
	};
}

describe("XC certificate lifecycle", () => {
	const fixtures = {
		AutoCertInitialize: "initializing",
		AutoCertStarted: "initializing",
		DomainChallengeStarted: "challenge_started",
		DnsDomainVerification: "dns_verification",
		PreDomainChallengePending: "dns_verification",
		DomainChallengePending: "dns_verification",
		DomainChallengeVerified: "domain_verified",
		AutoCertFinalize: "finalizing",
		AutoCertGenerationRetry: "retrying",
		CertificateValid: "issued",
		AutoCertRateLimited: "rate_limited",
		AutoCertAccountRateLimited: "rate_limited",
		AutoCertDomainRateLimited: "rate_limited",
		AutoCertError: "generation_error",
		CertificateInvalid: "invalid",
		CertificateExpired: "expired",
		AutoCertDisabled: "disabled",
		AutoCertNotApplicable: "not_applicable",
	};

	it("covers every state in the pinned XC schema", async () => {
		const source = await Bun.file(
			new URL("../src/internal-urls/api-spec-index.generated.ts", import.meta.url),
		).text();
		const enums = [...source.matchAll(/"virtual_hostCertificationState": \{.*?"enum": (\[[^\]]+\])/gs)];
		expect(enums.length).toBeGreaterThan(0);
		for (const [, values] of enums) expect(JSON.parse(values!).sort()).toEqual(Object.keys(fixtures).sort());
		for (const [rawState, stage] of Object.entries(fixtures)) {
			expect(observeCertificate(target, state(rawState))).toMatchObject({ lifecycle: { stage, rawState } });
		}
	});

	it("distinguishes unsupported, conflicting, and missing state from changed identity", () => {
		const resource = state("FutureState");
		expect(observeCertificate(target, resource)?.lifecycle).toMatchObject({
			stage: "unrecognized",
			rawState: "FutureState",
		});
		expect(
			observeCertificate(target, { ...resource, get_spec: { cert_state: "CertificateValid" } })?.lifecycle,
		).toMatchObject({ stage: "conflicting" });
		expect(observeCertificate(target, state(""))?.lifecycle).toMatchObject({ stage: "missing" });
		expect(observeCertificate(target, resource, { expectedUid: "earlier" })?.lifecycle).toMatchObject({
			stage: "identity_changed",
		});
	});

	it("uses the named DNS info only as supplemental evidence in a DNS stage", async () => {
		const paths: string[] = [];
		const { workflow, snapshot, manager } = harness({
			request: async path => {
				paths.push(path);
				return path.endsWith("get-dns-info")
					? response(200, { dns_info: { host_name: host, dns_info: [{ ip_address: "192.0.2.8" }] } })
					: response(200, state("PreDomainChallengePending"));
			},
			dns: () => ({
				challenge: async () => ({ status: "unavailable", cnameVerified: false }),
				caa: async domain => ({ identifier: domain, status: "unavailable" }),
				parentDelegates: async () => false,
				observations: [],
			}),
		});
		const result = await workflow.check(snapshot, workflow.resolve(snapshot, target));
		expect(paths).toEqual([target.path, `${target.path}/get-dns-info`]);
		expect(result.lifecycle).toMatchObject({
			stage: "dns_verification",
			rawState: "PreDomainChallengePending",
			dnsInfo: { available: true, hostname: host, addresses: ["192.0.2.8"] },
		});
		expect(result.dns?.challenges[0]).toMatchObject({ owner, evidence: { status: "unavailable" } });
		manager.dispose();
	});

	it("checks TLS again after the serving route changes on the same public listener", async () => {
		let reads = 0;
		const { workflow, snapshot, manager } = harness({
			request: async () => {
				const resource = state("CertificateValid");
				const routes = ++reads === 1 ? [] : [{ direct_response_route: {} }];
				return response(200, { ...resource, spec: { ...resource.spec, routes } });
			},
			tls: async () => [{ host, status: reads === 1 ? "failed" : "verified", retryable: reads === 1 }],
		});
		const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 3)!;
		await manager.waitForAll();
		const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
		expect(result.lifecycle?.transitions).toEqual([expect.objectContaining({ rawState: "CertificateValid" })]);
		expect(result.lifecycle?.delivery).toBe("verified");
		expect(result.tlsHistory?.map(event => event.targets[0]?.status)).toEqual(["failed", "verified"]);
		manager.dispose();
	});

	it("records repeated and skipped observations and retains the last stage through a failed read", async () => {
		const replies = [
			response(200, state("AutoCertInitialize")),
			response(503),
			response(200, state("AutoCertInitialize")),
			response(200, state("AutoCertFinalize")),
			response(200, state("AutoCertInitialize")),
		];
		const { workflow, snapshot, manager } = harness({ request: async () => replies.shift()! });
		const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 5)!;
		await manager.waitForAll();
		const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
		expect(result.status).toBe("deadline");
		expect(result.lifecycle).toMatchObject({
			stage: "initializing",
			rawState: "AutoCertInitialize",
			stageElapsedSeconds: 60,
			transitions: [
				{ rawState: "AutoCertInitialize", elapsedSeconds: 0 },
				{ rawState: "AutoCertFinalize", elapsedSeconds: 180 },
				{ rawState: "AutoCertInitialize", elapsedSeconds: 240 },
			],
			readFailures: [{ status: 503, elapsedSeconds: 60 }],
		});
		manager.dispose();
	});
});

describe("certificate session workflow", () => {
	it("keeps repair arguments inert when starting and reading a certificate job", async () => {
		const { snapshot, session, manager } = harness({});
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(state("AutoCertError")));
		try {
			const resource = state();
			const handoff = certificateWorkflow(session).handoff(
				snapshot,
				target,
				observeCertificate(target, resource)!,
				resource,
			)!;
			const tool = new DomainChallengePendingTool(session);
			const repairArguments = {
				repair: { kind: "publish" as const },
				proposalId: "discarded",
				replacementId: "discarded",
			};
			const started = await tool.execute("certificate", {
				action: "start",
				handoffId: handoff.id,
				...repairArguments,
			});
			expect(started.isError).toBeUndefined();
			expect(started.details?.jobId).toBeString();
			await manager.waitForAll();
			const status = await tool.execute("certificate", {
				action: "status",
				jobId: started.details!.jobId,
				...repairArguments,
			});
			expect(status.details?.certificate).toMatchObject({ status: "certificate_error" });
			expect(fetcher.mock.calls).toHaveLength(1);
			expect(fetcher.mock.calls[0]?.[1]?.method).toBe("GET");
		} finally {
			fetcher.mockRestore();
			manager.dispose();
		}
	});

	it("blocks name hints that disagree with a trusted handoff before starting the job", async () => {
		const { snapshot, session, manager } = harness({});
		const resource = state();
		const handoff = certificateWorkflow(session).handoff(
			snapshot,
			target,
			observeCertificate(target, resource)!,
			resource,
		)!;
		const tool = new DomainChallengePendingTool(session);
		const result = await tool.execute("certificate", {
			action: "start",
			handoffId: handoff.id,
			namespace: target.namespace,
			name: "other",
		});
		expect(result.isError).toBe(true);
		expect(result.details?.summary).toContain("does not match");
		expect(manager.getAllJobs()).toEqual([]);
		manager.dispose();
	});

	it("reads an existing job when the model repeats the start budget and matching identity", async () => {
		const { snapshot, session, manager } = harness({});
		const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(state()));
		try {
			const resource = state();
			const handoff = certificateWorkflow(session).handoff(
				snapshot,
				target,
				observeCertificate(target, resource)!,
				resource,
			)!;
			const tool = new DomainChallengePendingTool(session);
			const hints = { namespace: target.namespace, name: target.name, handoffId: handoff.id, maxMinutes: 10 };
			const started = await tool.execute("start", { action: "start", ...hints });
			const jobId = started.details?.jobId;
			if (!jobId) throw new Error("Expected a running certificate job");
			const checked = await tool.execute("check", { action: "check", ...hints });
			const status = await tool.execute("status", { action: "status", jobId, ...hints });
			expect(checked.details?.jobId).toBe(jobId);
			expect(status.details?.jobId).toBe(jobId);
			expect(status.content[0]).toMatchObject({ text: expect.stringContaining("Report this observation now") });
			expect((await tool.execute("other", { action: "status", jobId, ...hints, name: "other" })).isError).toBe(true);
			const cancelled = await tool.execute("cancel", { action: "cancel", jobId, ...hints });
			expect(cancelled.details?.summary).toContain("cancelled");
			expect(fetcher).toHaveBeenCalledTimes(1);
			await manager.waitForAll();
		} finally {
			manager.dispose();
			fetcher.mockRestore();
		}
	});

	it("starts once, polls once per minute, and delivers an independent TLS observation", async () => {
		let reads = 0;
		const { workflow, snapshot, manager, completions, handoff } = harness({
			request: async path => {
				expect(path).toBe(target.path);
				return response(200, state(++reads === 1 ? "AutoCertStarted" : "CertificateValid"));
			},
			tls: async (domains, port) => {
				expect(domains).toEqual([host]);
				expect(port).toBe(443);
				return [{ host, status: "failed", reason: "certificate trust failure" }];
			},
		});
		const reference = workflow.resolve(snapshot, undefined, handoff().id);
		const job = workflow.start(snapshot, reference, 10)!;
		expect(workflow.start(snapshot, workflow.resolve(snapshot, target), 10)).toEqual({ id: job.id, existing: true });
		await manager.waitForAll();
		await manager.drainDeliveries();
		expect(reads).toBe(2);
		expect(completions).toHaveLength(1);
		expect(completions[0]).toContain("XC certificate valid");
		expect(completions[0]).toContain("live TLS failed");
		const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
		expect(result.timeline).toEqual([
			{ elapsedSeconds: 0, state: "AutoCertStarted" },
			{ elapsedSeconds: 60, state: "CertificateValid" },
		]);
		manager.dispose();
	});

	it("rechecks transient public TLS after issuance and retains both observations", async () => {
		let probes = 0;
		let reads = 0;
		const { workflow, snapshot, manager } = harness({
			request: async () => {
				reads++;
				return response(200, state("CertificateValid"));
			},
			tls: async () =>
				++probes === 1
					? [{ host, status: "failed", reason: "ECONNRESET", retryable: true }]
					: [{ host, status: "verified" }],
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 3)!;
			await manager.waitForAll();
			const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
			expect(reads).toBe(2);
			expect(result).toMatchObject({
				status: "valid",
				elapsedSeconds: 60,
				tls: [{ host, status: "verified" }],
				tlsHistory: [
					{ elapsedSeconds: 0, targets: [{ host, status: "failed", reason: "ECONNRESET" }] },
					{ elapsedSeconds: 60, targets: [{ host, status: "verified" }] },
				],
			});
		} finally {
			manager.dispose();
		}
	});

	it("revalidates the public listener before retrying TLS for the same UID", async () => {
		let probes = 0;
		let reads = 0;
		const { workflow, snapshot, manager } = harness({
			request: async () => {
				const resource = state("CertificateValid");
				if (++reads === 1) return response(200, resource);
				const { advertise_on_public_default_vip, ...spec } = resource.spec;
				return response(200, { ...resource, spec: { ...spec, do_not_advertise: {} } });
			},
			tls: async () => {
				probes++;
				return [{ host, status: "failed", reason: "ECONNRESET", retryable: true }];
			},
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 3)!;
			await manager.waitForAll();
			expect(workflow.job(snapshot, job.id)?.resultDetails?.certificate).toMatchObject({ status: "changed" });
			expect(probes).toBe(1);
			expect(reads).toBe(2);
		} finally {
			manager.dispose();
		}
	});

	it("keeps confirmed issuance when public TLS stays unavailable until the deadline", async () => {
		const { workflow, snapshot, manager } = harness({
			request: async () => response(200, state("CertificateValid")),
			tls: async () => [{ host, status: "failed", reason: "ECONNRESET", retryable: true }],
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 2)!;
			await manager.waitForAll();
			const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
			expect(result).toMatchObject({
				status: "valid",
				attempts: 2,
				elapsedSeconds: 120,
				tls: [{ host, status: "failed" }],
			});
			expect(result.next).toContain("deadline");
		} finally {
			manager.dispose();
		}
	});

	it("keeps issuance and TLS evidence if the last named read is temporarily unavailable", async () => {
		let reads = 0;
		let probes = 0;
		const { workflow, snapshot, manager } = harness({
			request: async () => (++reads === 1 ? response(200, state("CertificateValid")) : response(503)),
			tls: async () => {
				probes++;
				return [{ host, status: "failed", reason: "ECONNRESET", retryable: true }];
			},
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 2)!;
			await manager.waitForAll();
			expect(workflow.job(snapshot, job.id)?.resultDetails?.certificate).toMatchObject({
				status: "valid",
				attempts: 2,
				timeline: [{ state: "CertificateValid" }, { state: "XC HTTP 503" }],
				tls: [{ reason: "ECONNRESET" }],
				next: expect.stringContaining("deadline"),
			});
			expect(probes).toBe(1);
		} finally {
			manager.dispose();
		}
	});

	it("stops on a permanent TLS verification error even if another target failed transiently", async () => {
		const { workflow, snapshot, manager } = harness({
			request: async () => response(200, state("CertificateValid")),
			tls: async () => [
				{ host, status: "failed", reason: "ECONNRESET", retryable: true },
				{ host, status: "failed", reason: "ERR_TLS_CERT_ALTNAME_INVALID" },
			],
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 2)!;
			await manager.waitForAll();
			expect(workflow.job(snapshot, job.id)?.resultDetails?.certificate).toMatchObject({
				status: "valid",
				attempts: 1,
				tls: [{ reason: "ECONNRESET" }, { reason: "ERR_TLS_CERT_ALTNAME_INVALID" }],
			});
		} finally {
			manager.dispose();
		}
	});

	it("cancels during the TLS retry delay without another named read", async () => {
		const waiting = Promise.withResolvers<void>();
		let reads = 0;
		const { workflow, snapshot, manager, completions } = harness({
			request: async () => {
				reads++;
				return response(200, state("CertificateValid"));
			},
			tls: async () => [{ host, status: "failed", reason: "ECONNRESET", retryable: true }],
			sleep: async (_ms, signal) => {
				waiting.resolve();
				return new Promise((_, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
				);
			},
		});
		try {
			const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 2)!;
			await waiting.promise;
			expect(manager.cancel(job.id)).toBe(true);
			await manager.waitForAll();
			expect(manager.getJob(job.id)?.status).toBe("cancelled");
			expect(reads).toBe(1);
			expect(completions).toEqual([]);
		} finally {
			manager.dispose();
		}
	});

	it("does not wait on transient TLS during an explicit check", async () => {
		const { workflow, snapshot, manager } = harness({
			request: async () => response(200, state("CertificateValid")),
			tls: async () => [{ host, status: "failed", reason: "ECONNRESET", retryable: true }],
		});
		try {
			expect(await workflow.check(snapshot, workflow.resolve(snapshot, target))).toMatchObject({
				status: "valid",
				attempts: 1,
				elapsedSeconds: 0,
				tls: [{ status: "failed" }],
			});
		} finally {
			manager.dispose();
		}
	});

	it.each(["replacement-uid", ""])("stops when the resource UID becomes %s", async uid => {
		const { workflow, snapshot, handoff, manager } = harness({
			request: async () => response(200, state("CertificateValid", uid)),
		});
		const result = await workflow.check(snapshot, workflow.resolve(snapshot, undefined, handoff().id));
		expect(result.status).toBe("changed");
		expect(result.tls).toBeUndefined();
		manager.dispose();
	});

	it.each([
		["AutoCertDomainRateLimited", "ca_rate_limit"],
		["AutoCertError", "certificate_error"],
		["OtherState", "unavailable"],
	] as const)("classifies %s", async (xc, want) => {
		const { workflow, snapshot, manager } = harness({ request: async () => response(200, state(xc)) });
		expect((await workflow.check(snapshot, workflow.resolve(snapshot, target))).status).toBe(want);
		manager.dispose();
	});

	it("honors Retry-After and stops polling at the deadline", async () => {
		let reads = 0;
		const { workflow, snapshot, manager } = harness({
			request: async () => (++reads === 1 ? response(429, null, "90") : response(200, state())),
		});
		const job = workflow.start(snapshot, workflow.resolve(snapshot, target), 3)!;
		await manager.waitForAll();
		const result = workflow.job(snapshot, job.id)?.resultDetails?.certificate as CertificateResult;
		expect(result.status).toBe("deadline");
		expect(result.attempts).toBe(3);
		expect(result.elapsedSeconds).toBe(180);
		expect(result.timeline.map(entry => entry.elapsedSeconds)).toEqual([0, 90]);
		manager.dispose();
	});

	it.each(["cancel", "switch"] as const)("aborts active work on %s", async action => {
		let reads = 0;
		const { workflow, snapshot, manager, switchSession, completions, handoff } = harness({
			request: async (_path, signal) => {
				reads++;
				return new Promise((_, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
				);
			},
		});
		const id = handoff().id;
		const { id: jobId } = workflow.start(snapshot, workflow.resolve(snapshot, undefined, id), 10)!;
		if (action === "cancel") expect(manager.cancel(jobId)).toBe(true);
		else {
			switchSession();
			workflow.scopeChanged();
			expect(() => workflow.resolve(snapshot, undefined, id)).toThrow("unavailable");
			expect(workflow.job(snapshot, jobId)).toBeUndefined();
		}
		await manager.waitForAll();
		expect(manager.getJob(jobId)?.status).toBe("cancelled");
		expect(reads).toBe(1);
		expect(completions).toEqual([]);
		manager.dispose();
	});
});

function rrset(value = challenge.value) {
	return { ttl: 300, txt_record: { name: "_acme-challenge.app", values: [value] } };
}

describe("approved DNS changes", () => {
	it.each(["approved", "existing", "stale", "rejected", "ambiguous"] as const)(
		"revalidates %s proposals",
		async mode => {
			let saved = false;
			let version = "zone-uid";
			const writes: unknown[] = [];
			const request: CertificateRequest = async (path, _signal, payload) => {
				if (path === target.path) return response(200, state("DomainChallengePending", "lb-uid", [challenge]));
				if (path === zonePath)
					return response(200, {
						metadata: { name: "example.test", namespace: "system" },
						system_metadata: { uid: version },
						spec: {
							primary: { rr_set_group: [{ metadata: { name: "validation" }, rr_set: saved ? [rrset()] : [] }] },
						},
						status: [{ verification_status: { volterra_nameservers: ["ns.example.test"] } }],
					});
				if (path === rrsetPath)
					return saved
						? response(200, {
								dns_zone_name: "example.test",
								group_name: "validation",
								record_name: "_acme-challenge.app",
								type: "TXT",
								rrset: rrset(),
							})
						: response(404);
				expect(path).toBe(groupPath);
				writes.push(payload);
				saved = true;
				if (mode === "ambiguous") throw new Error("Connection lost after dispatch");
				return response(200);
			};
			const { workflow, snapshot, manager, session } = harness({
				request,
				dns: () => ({
					observations: [],
					challenge: async () => ({
						status: saved ? "present" : "nodata",
						authority: { zone: "example.test", servers: ["ns.example.test"] },
						cnameVerified: false,
						canPropose: !saved,
					}),
					caa: async identifier => ({ identifier, status: "no_policy" }),
					parentDelegates: async () => true,
				}),
			});
			const result = await workflow.check(snapshot, workflow.resolve(snapshot, target));
			expect(result.status).toBe("dns_action");
			const proposal = result.proposals?.[0];
			if (!proposal) throw new Error("Expected a DNS proposal");
			await expect(workflow.apply(snapshot, proposal.id)).rejects.toThrow("Explicit human confirmation");
			if (mode === "existing") saved = true;
			if (mode === "stale") version = "new-zone-uid";
			session.getActiveHumanInput = () => ({
				text: mode === "rejected" ? "No" : `Approve DNS proposal ${proposal.id}`,
				timestamp: 1_000_001,
			});
			if (mode === "rejected" || mode === "stale") {
				await expect(workflow.apply(snapshot, proposal.id)).rejects.toThrow();
				expect(writes).toHaveLength(0);
			} else {
				const applied = await workflow.apply(snapshot, proposal.id);
				expect(applied.configuration).toBe(
					mode === "existing" ? "verified_noop" : mode === "ambiguous" ? "matching_record_observed" : "saved",
				);
				expect(applied.visibility).toBe("present");
				expect(writes).toEqual(
					mode === "existing" ? [] : [{ dns_zone_name: "example.test", group_name: "validation", rrset: rrset() }],
				);
				await expect(workflow.apply(snapshot, proposal.id)).rejects.toThrow("unavailable");
			}
			manager.dispose();
		},
	);
});

const answer = (owner: string, type: number, value: string): DnsAnswer => ({ owner, type, value, ttl: 300 });
const reply = (answers: DnsAnswer[] = [], code: DnsReply["code"] = "NOERROR", authoritative = false): DnsReply => ({
	code,
	authoritative,
	answers,
	authority: [],
	truncated: false,
	extendedErrors: [],
});

describe("DNS evidence", () => {
	const recursive = "192.0.2.53";
	const authorityIp = "8.8.8.8";
	const canonical = "destination.validation.example.test";
	const ns = "ns.example.test";
	const zone = "example.test";
	const child = "validation.example.test";
	function resolver(options: { txt?: string; stale?: boolean; dnssec?: boolean; wrongAlias?: boolean }) {
		const query = async (server: string, name: string, type: DnsType, rd: boolean) => {
			expect(server).toBe(rd ? recursive : authorityIp);
			if (name === ns && type === "A") return reply([answer(ns, 1, authorityIp)]);
			if (type === "NS" && [zone, child].includes(name)) return reply([answer(name, 2, ns)]);
			if (name === owner && type === "CNAME")
				return reply([answer(name, 5, options.wrongAlias ? "wrong.example.test" : canonical)], "NOERROR", !rd);
			if (name === canonical && type === "TXT")
				return options.stale && rd
					? { ...reply([], "NXDOMAIN"), negativeTtl: 247 }
					: reply([answer(name, 16, "destination-token")], "NOERROR", !rd);
			if (name === owner && type === "TXT") {
				if (options.dnssec && rd) return { ...reply([], "SERVFAIL"), extendedErrors: [6] };
				return reply(options.txt ? [answer(name, 16, options.txt)] : [], "NOERROR", !rd);
			}
			return reply();
		};
		return new CertificateDns(new AbortController().signal, query, [recursive]);
	}

	it("follows a CNAME to the delegated TXT owner and detects a stale recursive NXDOMAIN", async () => {
		const delegated = resolver({});
		expect(await delegated.challenge(owner, "CNAME", canonical)).toMatchObject({
			status: "present",
			cnameVerified: true,
		});
		expect(delegated.observations.some(row => row.owner === child && row.type === "NS")).toBe(true);
		const stale = resolver({ stale: true });
		expect(await stale.challenge(owner, "CNAME", canonical)).toMatchObject({ status: "resolver_disagreement" });
		expect(stale.observations.some(row => row.negativeTtl === 247)).toBe(true);
	});

	it("distinguishes missing and incorrect records from explicit DNSSEC failure", async () => {
		expect((await resolver({}).challenge(owner, "TXT", "token")).status).toBe("nodata");
		expect((await resolver({ txt: "incorrect" }).challenge(owner, "TXT", "token")).status).toBe("wrong_record");
		expect((await resolver({ wrongAlias: true }).challenge(owner, "CNAME", canonical)).status).toBe("wrong_record");
		expect((await resolver({ dnssec: true }).challenge(owner, "TXT", "token")).status).toBe("dnssec_error");
	});

	it("checks inherited CAA wildcard and DNS-01 policy, attributing restrictions only to a known CA", async () => {
		const dns = new CertificateDns(
			new AbortController().signal,
			async (_server, name, type) => {
				if (type !== "CAA" || name !== zone) return reply();
				return reply([
					{ ...answer(zone, 257, "letsencrypt.org"), caa: { flags: 0, tag: "issue" } },
					{
						...answer(zone, 257, "letsencrypt.org; validationmethods=http-01"),
						caa: { flags: 0, tag: "issuewild" },
					},
				]);
			},
			[recursive],
		);
		expect(await dns.caa(host, "letsencrypt.org")).toMatchObject({ owner: zone, status: "policy" });
		expect(await dns.caa(`*.${host}`, "letsencrypt.org")).toMatchObject({ owner: zone, status: "restricted" });
		expect(await dns.caa(`*.${host}`)).toMatchObject({ owner: zone, status: "policy" });
	});
});
