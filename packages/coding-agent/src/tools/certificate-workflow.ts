import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { jsonFields, mutationUid } from "@f5-sales-demo/pi-resource-management";
import { CreateQuotaPreflight } from "@f5-sales-demo/xcsh-f5-core";
import { CertificateDns, configuredDomain, sameValues } from "../services/certificate-dns";
import { dnsName } from "../services/certificate-dns-wire";
import { shouldRetryCertificateTls, verifyCertificateTls } from "../services/certificate-tls";
import { type ContextExecutionSnapshot, captureNextContextExecution } from "../services/context-execution";
import { XCSHApiClient } from "../services/xcsh-api-client";
import { XCSH_API_TOKEN, XCSH_API_URL, XCSH_LOGIN_PROFILE, XCSH_NAMESPACE } from "../services/xcsh-env";
import type { ToolSession } from ".";
import { CertificateRepairs } from "./certificate-repair";
import {
	type CertificateLifecycle,
	type CertificateProvisioning,
	certificateDnsWaiting,
	certificateErrors,
	certificateRateLimited,
	certificateSpecs,
	type DnsRecord,
	type namedHttpLoadBalancer,
	observeCertificate,
	pendingCertificateStates,
} from "./xcsh-api-certificate";
import { XcApiReadScope } from "./xcsh-api-read-scope";
import { checkImmutableMutation, loadCertificateReplacement } from "./xcsh-api-replacement";

type Fields = Record<string, unknown>;
export type Target = NonNullable<ReturnType<typeof namedHttpLoadBalancer>>;
type Binding = {
	target: Target;
	uid: string;
	domains: string[];
	listener: string;
	exposure: string;
	publicPort?: number;
};
type Admission = { sessionId: string | null; scope: string };
type Handoff = { binding: Binding; admission: Admission };
type JobReference = { target: Target; binding?: Binding; admission: Admission; expectedUid?: string };
type Status =
	| "valid"
	| "pending"
	| "deadline"
	| "dns_action"
	| "certificate_error"
	| "ca_rate_limit"
	| "unavailable"
	| "changed"
	| "cancelled";
export type CertificateRequest = XCSHApiClient["certificateRequest"];
export type CertificateDnsChecks = Pick<CertificateDns, "challenge" | "caa" | "parentDelegates" | "observations">;
type Challenge = Awaited<ReturnType<CertificateDnsChecks["challenge"]>>;
type CertificateDnsInfo = {
	status: number;
	requestId: string;
	available: boolean;
	hostname?: string;
	addresses: string[];
};
type DnsRecordChange = {
	zone: string;
	zoneUid: string;
	group: string;
	owner: string;
	relativeOwner: string;
	type: DnsRecord["type"];
	value: string;
	ttl: number;
};
type DnsProposal = DnsRecordChange & { id: string };
type StoredProposal = {
	proposal: DnsProposal;
	handoff: Handoff;
	created: number;
	applying?: boolean;
};
type CertificateTlsTargets = Awaited<ReturnType<typeof verifyCertificateTls>>;
export type CertificateResult = {
	status: Status;
	lifecycle?: CertificateLifecycle & {
		transitions: {
			rawState: string;
			stage: CertificateLifecycle["stage"];
			elapsedSeconds: number;
			requestId?: string;
		}[];
		readFailures: { status: number; elapsedSeconds: number; requestId?: string }[];
		delivery?: "verified" | "partial" | "failed" | "skipped";
		dnsInfo?: CertificateDnsInfo;
		lastRead?: CertificateLifecycle;
	};
	target: Target;
	attempts: number;
	elapsedSeconds: number;
	timeline: { elapsedSeconds: number; state: string }[];
	requests: { requestId: string; status: number }[];
	next: string;
	certificate?: CertificateProvisioning;
	dns?: {
		challenges: { record?: DnsRecord; owner: string; evidence: Challenge }[];
		caa: Awaited<ReturnType<CertificateDnsChecks["caa"]>>[];
		observations: CertificateDnsChecks["observations"];
		xcInfo?: CertificateDnsInfo;
	};
	tls?: CertificateTlsTargets;
	tlsHistory?: { elapsedSeconds: number; targets: CertificateTlsTargets }[];
	proposals?: DnsProposal[];
	jobId?: string;
};
const maximumCheckMs = 25_000;
const defaultIntervalMs = 60_000;
const proposalLifetimeMs = 15 * 60_000;
const stores = new WeakMap<ToolSession, CertificateWorkflow>();
const nowMs = () => Math.round(performance.now());

export interface CertificateDependencies {
	request?: CertificateRequest;
	dns?: (signal: AbortSignal) => CertificateDnsChecks;
	tls?: typeof verifyCertificateTls;
	now?: () => number;
	wallNow?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export function certificateWorkflow(session: ToolSession) {
	let workflow = stores.get(session);
	if (!workflow) {
		workflow = new CertificateWorkflow(session);
		stores.set(session, workflow);
	}
	return workflow;
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	const fields = jsonFields(value);
	return fields
		? Object.fromEntries(
				Object.keys(fields)
					.sort()
					.map(key => [key, canonical(fields[key])]),
			)
		: value;
}

function bind(target: Target, uid: string | undefined, resource: Fields | undefined): Binding | undefined {
	const specs = certificateSpecs(resource);
	const listeners = specs.map(spec => jsonFields(spec?.https_auto_cert)).filter(value => value !== undefined);
	const listener = listeners[0];
	const exposures = specs.flatMap(spec =>
		Object.entries(spec ?? {}).filter(
			([key, value]) => jsonFields(value) && (key.startsWith("advertise_") || key === "do_not_advertise"),
		),
	);
	const exposure = [...new Set(exposures.map(entry => JSON.stringify(canonical(entry))))];
	const domainLists = specs.flatMap(spec => (Array.isArray(spec?.domains) ? [spec.domains] : []));
	if (
		!uid ||
		!listener ||
		specs.some(spec => jsonFields(spec?.https) || jsonFields(spec?.http)) ||
		listeners.some(other => (other.port || 443) !== (listener.port || 443)) ||
		exposure.length > 1 ||
		!domainLists.length ||
		domainLists.some(list => !list.length || !list.every(configuredDomain))
	)
		return;
	const [domains = [], ...other] = domainLists.map(list => [...new Set(list.map(dnsName))].sort());
	if (other.some(list => !sameValues(domains, list))) return;
	return {
		target,
		uid,
		domains,
		listener: JSON.stringify(canonical(listener)),
		exposure: exposure[0] ?? "",
		publicPort: publicPort(resource),
	};
}

function publicPort(resource: Fields | undefined) {
	const specs = certificateSpecs(resource);
	const listener = specs.map(spec => jsonFields(spec?.https_auto_cert)).find(Boolean);
	if (
		!listener ||
		listener.port_ranges != null ||
		!specs.some(
			spec =>
				jsonFields(spec?.advertise_on_public_default_vip) ||
				jsonFields(spec?.advertise_on_public_default_vip_with_port),
		)
	)
		return;
	if (
		specs.some(spec =>
			["advertise_custom", "advertise_on_private_default_vip", "do_not_advertise"].some(key =>
				jsonFields(spec?.[key]),
			),
		)
	)
		return;
	const port = listener.port === undefined || listener.port === 0 ? 443 : listener.port;
	return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function knownIssuer(resource: Fields | undefined) {
	const issuers = [resource, ...certificateSpecs(resource)]
		.map(fields => jsonFields(fields?.auto_cert_info)?.auto_cert_issuer)
		.filter((issuer): issuer is string => typeof issuer === "string" && !!issuer.trim())
		.map(issuer => issuer.trim().toLowerCase());
	const mapped = issuers.map(issuer => (/^let['’]?s encrypt$/.test(issuer) ? "letsencrypt.org" : issuer));
	return mapped.length && mapped.every(issuer => issuer === mapped[0]) && configuredDomain(mapped[0])
		? mapped[0]
		: undefined;
}

function sameBinding(left: Binding, right: Binding) {
	return (
		left.target.path === right.target.path &&
		left.uid === right.uid &&
		left.listener === right.listener &&
		left.exposure === right.exposure &&
		left.publicPort === right.publicPort &&
		sameValues(left.domains, right.domains)
	);
}

function scopeKey(snapshot: ContextExecutionSnapshot) {
	const env = snapshot.environment;
	return createHash("sha256")
		.update(
			JSON.stringify([
				snapshot.authority,
				snapshot.delegatedTenant?.tenantId,
				env[XCSH_API_URL]?.replace(/\/+$/, ""),
				env[XCSH_API_TOKEN],
				env[XCSH_LOGIN_PROFILE],
				env[XCSH_NAMESPACE],
			]),
		)
		.digest("hex");
}

function challengeOwners(binding: Binding) {
	return [...new Set(binding.domains.map(domain => `_acme-challenge.${domain.replace(/^\*\./, "")}`))];
}

function label(status: Status) {
	return {
		valid: "XC certificate valid",
		pending: "XC certificate pending",
		deadline: "XC certificate pending at deadline",
		dns_action: "DNS action needed",
		certificate_error: "XC certificate error",
		ca_rate_limit: "CA rate limit",
		unavailable: "Certificate evidence unavailable",
		changed: "Load balancer identity or certificate configuration changed",
		cancelled: "Certificate verification cancelled",
	}[status];
}

function tlsCoverage(tls: CertificateResult["tls"]) {
	if (!tls) return;
	const verified = tls.filter(target => target.status === "verified").length;
	if (verified && verified === tls.length) return "verified";
	if (verified) return "partial";
	return tls.some(target => target.status === "failed") ? "failed" : "skipped";
}

function deliveryFindings(result: CertificateResult) {
	return [
		...new Set([
			...(result.dns?.xcInfo
				? [
						`Named XC DNS info · HTTP ${result.dns.xcInfo.status}` +
							(result.dns.xcInfo.hostname ? ` · ${result.dns.xcInfo.hostname}` : "") +
							(result.dns.xcInfo.addresses.length ? ` · ${result.dns.xcInfo.addresses.join(", ")}` : ""),
					]
				: []),
			...(result.dns?.challenges.map(({ owner, evidence }) => `${owner}: ${evidence.status}`) ?? []),
			...(result.dns?.caa.map(policy => `CAA ${policy.identifier}: ${policy.status}`) ?? []),
			...(result.tls?.flatMap(row => (row.reason ? [`${row.host}: ${row.reason}`] : [])) ?? []),
		]),
	];
}

function confirmedEmptyServingRoutes(resource: Fields | undefined) {
	const specs = certificateSpecs(resource).filter(
		spec => Array.isArray(spec?.domains) && jsonFields(spec?.https_auto_cert),
	);
	return (
		specs.length > 0 &&
		specs.every(spec =>
			[spec!.routes, spec!.default_route_pools].every(
				list => list === undefined || (Array.isArray(list) && !list.length),
			),
		)
	);
}

export function certificateSummary(result: CertificateResult) {
	const tls = result.tls;
	const verified = tls?.filter(target => target.status === "verified").length ?? 0;
	const coverage = tlsCoverage(tls);
	return (
		`${label(result.status)} · ${result.target.namespace}/${result.target.name} · ${result.elapsedSeconds}s` +
		(coverage ? ` · live TLS ${coverage} (${verified}/${tls?.length} observations verified)` : "")
	);
}

export function certificateReport(result: CertificateResult) {
	return [
		certificateSummary(result),
		result.next,
		`XC observations: ${result.attempts}.`,
		...(result.lifecycle
			? [
					`Observed stage: ${result.lifecycle.stage} for ${result.lifecycle.stageElapsedSeconds}s.`,
					...result.lifecycle.findings,
				]
			: []),
		...(result.lifecycle?.certificateFields?.map(({ field, value }) => `${field} = ${value}`) ?? []),
		...result.timeline.map(entry => `+${entry.elapsedSeconds}s · ${entry.state}`),
		...result.requests.map(entry => `XC request ${entry.requestId} · HTTP ${entry.status}`),
		...(result.certificate?.observations.map(entry => `${entry.field} = ${entry.value}`) ?? []),
		...(result.certificate?.uid ? [`XC resource UID ${result.certificate.uid}`] : []),
		...(result.dns?.challenges.map(
			({ owner, record, evidence }) =>
				`${owner} · ${record?.type ?? "delegation"} · ${evidence.status.replaceAll("_", " ")}` +
				(evidence.authority ? ` · ${evidence.authority.zone} (${evidence.authority.servers.join(", ")})` : "") +
				(evidence.detail ? ` · ${evidence.detail}` : ""),
		) ?? []),
		...(result.dns?.caa.map(
			policy =>
				`CAA ${policy.identifier} · ${policy.status.replaceAll("_", " ")}` +
				(policy.owner ? ` · policy at ${policy.owner}` : "") +
				(policy.reason ? ` · ${policy.reason}` : ""),
		) ?? []),
		...(result.dns?.observations.map(
			row =>
				`${row.source} · ${row.type} ${row.owner} · ${row.result}` +
				(row.values.length ? ` · ${JSON.stringify(row.values)}` : "") +
				(row.negativeTtl !== undefined ? ` · SOA negative TTL ${row.negativeTtl}s` : "") +
				(row.extendedErrors?.length ? ` · EDE ${row.extendedErrors.join(", ")}` : ""), // codespell:ignore ede
		) ?? []),
		...(result.tlsHistory?.slice(0, result.tls ? -1 : undefined).map(({ elapsedSeconds, targets }) => {
			const verified = targets.filter(target => target.status === "verified").length;
			const reasons = [...new Set(targets.flatMap(target => (target.reason ? [target.reason] : [])))];
			return (
				`+${elapsedSeconds}s · Live TLS ${verified}/${targets.length} verified` +
				(reasons.length ? ` · ${reasons.join(", ")}` : "")
			);
		}) ?? []),
		...(result.tls?.map(
			row =>
				`Live TLS ${row.host} · ${row.status}` +
				(row.address ? ` · ${row.address}` : "") +
				(row.reason ? ` · ${row.reason}` : "") +
				(row.validFrom && row.validTo ? ` · ${row.validFrom} to ${row.validTo}` : ""),
		) ?? []),
		...(result.proposals?.map(
			proposal =>
				`DNS proposal ${proposal.id}: zone ${proposal.zone}, group ${proposal.group}, ${proposal.type} ${proposal.owner} → ${JSON.stringify(proposal.value)}, TTL ${proposal.ttl}s. To authorize this exact change, enter “Approve DNS proposal ${proposal.id}”.`,
		) ?? []),
	].join("\n");
}

function canRetry(status: number) {
	return status === 0 || status === 429 || status >= 500;
}

function retryDelay(value: string | undefined, now: number) {
	if (!value) return defaultIntervalMs;
	const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
	return Math.max(defaultIntervalMs, Number.isFinite(delay) ? delay : 0);
}

function retain<T>(map: Map<string, T>, id: string, value: T) {
	map.set(id, value);
	if (map.size > 100) map.delete(map.keys().next().value!);
}

export class CertificateWorkflow {
	readonly #handoffs = new Map<string, Handoff>();
	readonly #jobs = new Map<string, JobReference>();
	readonly #proposals = new Map<string, StoredProposal>();
	#repairs?: { admission: Admission; workflow: CertificateRepairs };
	readonly #now: () => number;
	readonly #wallNow: () => number;
	readonly #dns: (signal: AbortSignal) => CertificateDnsChecks;
	readonly #pause: (ms: number, signal: AbortSignal) => Promise<void>;

	constructor(
		private readonly session: ToolSession,
		private readonly deps: CertificateDependencies = {},
	) {
		this.#now = deps.now ?? nowMs;
		this.#wallNow = deps.wallNow ?? Date.now;
		this.#dns = deps.dns ?? (signal => new CertificateDns(signal));
		this.#pause = deps.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
	}

	#admission(snapshot: ContextExecutionSnapshot): Admission {
		return { sessionId: this.session.getSessionId?.() ?? null, scope: scopeKey(snapshot) };
	}

	#matches(admission: Admission, current: Admission) {
		return admission.sessionId === current.sessionId && admission.scope === current.scope;
	}

	#current(admission: Admission) {
		return this.#matches(admission, this.#admission(captureNextContextExecution(this.session.settings)));
	}

	handoff(snapshot: ContextExecutionSnapshot, target: Target, certificate: CertificateProvisioning, resource: Fields) {
		if (!pendingCertificateStates.has(certificate.observations[0]?.value ?? "")) return;
		const binding = bind(target, certificate.uid, resource);
		if (!binding) return;
		const id = crypto.randomUUID();
		retain(this.#handoffs, id, { binding, admission: this.#admission(snapshot) });
		return { id, namespace: target.namespace, name: target.name, uid: binding.uid, domains: binding.domains };
	}

	scopeChanged() {
		if (this.#repairs && !this.#current(this.#repairs.admission)) this.#repairs = undefined;
		for (const [id, job] of this.#jobs) {
			if (this.#current(job.admission)) continue;
			this.session.certificateJobManager?.cancel(id);
			this.session.certificateJobManager?.acknowledgeDeliveries([id]);
		}
		for (const [id, handoff] of this.#handoffs) {
			if (!this.#current(handoff.admission)) this.#handoffs.delete(id);
		}
		for (const [id, stored] of this.#proposals) {
			if (!this.#current(stored.handoff.admission)) this.#proposals.delete(id);
		}
	}

	#request(snapshot: ContextExecutionSnapshot): CertificateRequest {
		if (this.deps.request) return this.deps.request;
		const env = snapshot.environment;
		const apiUrl = env[XCSH_API_URL];
		const apiToken = env[XCSH_API_TOKEN];
		if (!apiUrl || !apiToken) throw new Error("Connect an XC login profile before checking a certificate.");
		const url = URL.parse(apiUrl);
		if (url?.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
			throw new Error("The XC certificate workflow requires a valid HTTPS API origin.");
		const readScope = XcApiReadScope.load();
		if (
			readScope &&
			(snapshot.authority !== "context" ||
				snapshot.delegatedTenant ||
				!readScope.matches(apiUrl, env[XCSH_LOGIN_PROFILE], env[XCSH_NAMESPACE], apiToken))
		)
			throw new Error(readScope.explanation);
		const client = new XCSHApiClient({
			apiUrl,
			apiToken,
			delegatedTenant: snapshot.delegatedTenant,
			timeoutMs: 8000,
			...(readScope && { fetch: (url, init) => readScope.fetch(String(url), init ?? {}) }),
		});
		return client.certificateRequest.bind(client);
	}

	repairs(snapshot: ContextExecutionSnapshot) {
		const admission = this.#admission(snapshot);
		if (!this.#current(admission)) throw new Error("The active XC scope changed.");
		if (this.#repairs && this.#matches(this.#repairs.admission, admission)) return this.#repairs.workflow;
		const request = this.#request(snapshot);
		const env = snapshot.environment;
		const apiBase = env[XCSH_API_URL]?.replace(/\/+$/, "") ?? "";
		const tenantId = snapshot.delegatedTenant?.tenantId;
		const scope = {
			apiBase,
			tenantId,
			contextName: env[XCSH_LOGIN_PROFILE],
			stateDir: process.env.XCSH_REPLACEMENT_STATE_DIR,
		};
		const headers = { Authorization: `APIToken ${env[XCSH_API_TOKEN]}`, Accept: "application/json" };
		const current = () => this.#current(admission);
		const verify = async (target: Target, uid: string, signal: AbortSignal) => {
			const result = await this.#run(request, { target, admission, expectedUid: uid }, signal, 0);
			return { issuance: result.lifecycle?.stage ?? "unavailable", publicTls: tlsCoverage(result.tls) ?? "skipped" };
		};
		const createQuota = (signal: AbortSignal) =>
			new CreateQuotaPreflight(
				apiBase,
				{
					request: async query => {
						if (!current() || !query.url.startsWith(`${apiBase}/api/`))
							throw new Error("The quota read left the XC scope.");
						const response = await fetch(query.url, {
							headers,
							signal: query.signal ?? signal,
							redirect: "error",
						});
						return {
							httpStatus: response.status,
							body: await response
								.json()
								.then(jsonFields)
								.catch(() => undefined),
						};
					},
				},
				signal,
			);
		const workflow = new CertificateRepairs({
			tenant: snapshot.delegatedTenant?.tenantId ?? URL.parse(apiBase)?.hostname ?? "XC",
			now: this.#wallNow,
			human: () => this.session.getActiveHumanInput?.(),
			request: async (path, signal, payload, method) => {
				if (!this.#current(admission)) throw new Error("The active XC scope changed.");
				signal.throwIfAborted();
				return request(path, signal, payload, method);
			},
			verify,
			checkCreateQuota: (path, signal) => createQuota(signal).check(path),
			loadReplacement: (target, id) => loadCertificateReplacement({ ...scope, resourcePath: target.path }, id),
			recreate: async (target, preview, prepared, signal) => {
				if (!current() || XcApiReadScope.load() || !apiBase || !env[XCSH_API_TOKEN]) {
					throw new Error("Certificate replacement requires an active mutation-capable XC login profile.");
				}
				const result = await checkImmutableMutation({
					...scope,
					resourcePath: target.path,
					contract: prepared.contract,
					payload: prepared.after,
					recreate: true,
					replacementId: preview.replacementId,
					headers,
					signal,
					contextMatches: current,
					certificateRepair: {
						id: preview.replacementId ?? preview.id,
						uid: preview.uid,
						resourceVersion: preview.resourceVersion,
						originalCreate: prepared.originalCreate,
						before: prepared.before,
						...(prepared.recovery && {
							recovery: preview.strategy === "restore" ? "restore" : "resume",
							expectedAbsent: prepared.recovery.expectedAbsent,
							expectedStage: prepared.recovery.stage,
							expectedRestoring: prepared.recovery.restoring,
							readback: prepared.before,
						}),
					},
					createQuota: createQuota(signal),
				});
				const details = result?.details;
				const verified = !!details?.replacementUid && details.replacementStage === "complete" && !result?.isError;
				const evidence = verified
					? await verify(target, details.replacementUid!, signal).catch(() => ({
							issuance: "unavailable",
							publicTls: "skipped",
						}))
					: { issuance: "unavailable", publicTls: "skipped" };
				return {
					configuration: verified ? "saved" : details?.replacementId ? "replacement_pending" : "rejected",
					...evidence,
					replacementId: details?.replacementId,
					replacementStage: details?.replacementStage,
					replacementCode: details?.replacementCode,
					requests: (details?.replacementRequests ?? []).map(row => ({ ...row, status: row.status ?? 0 })),
				};
			},
		});
		this.#repairs = { admission, workflow };
		return workflow;
	}

	resolve(snapshot: ContextExecutionSnapshot, target: Target | undefined, handoffId?: string): JobReference {
		const admission = this.#admission(snapshot);
		if (!this.#current(admission)) throw new Error("The active XC scope changed.");
		if (handoffId) {
			const handoff = this.#handoffs.get(handoffId);
			if (!handoff || !this.#matches(handoff.admission, admission))
				throw new Error("Certificate handoff unavailable in the active session and XC scope.");
			return { target: handoff.binding.target, binding: handoff.binding, admission };
		}
		if (!target) throw new Error("Provide a handoff ID or the exact load balancer namespace and name.");
		const previous = [...this.#handoffs.values()]
			.reverse()
			.find(handoff => this.#matches(handoff.admission, admission) && handoff.binding.target.path === target.path);
		return { target, admission, binding: previous?.binding };
	}

	job(
		snapshot: ContextExecutionSnapshot,
		id: string,
		hints?: { namespace?: string; name?: string; handoffId?: string },
	) {
		const reference = this.#jobs.get(id);
		const admission = this.#admission(snapshot);
		if (!reference || !this.#matches(reference.admission, admission) || !this.#current(reference.admission)) return;
		if (
			(hints?.namespace && hints.namespace !== reference.target.namespace) ||
			(hints?.name && hints.name !== reference.target.name)
		)
			return;
		if (hints?.handoffId) {
			const handoff = this.#handoffs.get(hints.handoffId);
			if (
				!handoff ||
				!this.#matches(handoff.admission, admission) ||
				handoff.binding.target.path !== reference.target.path ||
				(reference.binding && !sameBinding(handoff.binding, reference.binding))
			)
				return;
		}
		return this.session.certificateJobManager?.getJob(id);
	}

	activeJob(reference: JobReference) {
		const manager = this.session.certificateJobManager;
		for (const job of manager?.getRunningJobs() ?? []) {
			const other = this.#jobs.get(job.id);
			if (
				other &&
				this.#matches(other.admission, reference.admission) &&
				other.target.path === reference.target.path &&
				(!reference.binding || !other.binding || sameBinding(reference.binding, other.binding))
			)
				return job;
		}
	}

	start(snapshot: ContextExecutionSnapshot, reference: JobReference, minutes: number) {
		const manager = this.session.certificateJobManager;
		if (!manager) return;
		const existing = this.activeJob(reference);
		if (existing) return { id: existing.id, existing: true };
		const request = this.#request(snapshot);
		const id = manager.register(
			"certificate",
			`Certificate ${reference.target.namespace}/${reference.target.name}`,
			async ({ signal, jobId, reportProgress }) => {
				const deadlineAt = this.#wallNow() + minutes * 60_000;
				const result = await this.#run(request, reference, signal, minutes, async (result, nextCheckAt) => {
					await reportProgress(
						certificateSummary(result),
						{ certificate: { ...result, jobId } },
						{
							state: nextCheckAt ? "waiting" : "checking",
							lastObservation: result.timeline.at(-1)?.state,
							nextCheckAt,
							deadlineAt,
						},
					);
				});
				return certificateReport({ ...result, jobId });
			},
			{ progress: { state: "checking", deadlineAt: this.#wallNow() + minutes * 60_000 } },
		);
		retain(this.#jobs, id, reference);
		return { id, existing: false };
	}

	check(snapshot: ContextExecutionSnapshot, reference: JobReference, signal?: AbortSignal) {
		return this.#run(this.#request(snapshot), reference, signal, 0);
	}

	async #run(
		request: CertificateRequest,
		reference: JobReference,
		signal: AbortSignal | undefined,
		minutes: number,
		progress?: (result: CertificateResult, nextCheckAt?: number) => Promise<void>,
	): Promise<CertificateResult> {
		const { target, admission } = reference;
		const start = this.#now();
		const budgetMs = minutes ? minutes * 60_000 : maximumCheckMs;
		const bounded = AbortSignal.any([AbortSignal.timeout(budgetMs), ...(signal ? [signal] : [])]);
		const requests: CertificateResult["requests"] = [];
		const timeline: CertificateResult["timeline"] = [];
		const tlsHistory: NonNullable<CertificateResult["tlsHistory"]> = [];
		const transitions: NonNullable<CertificateResult["lifecycle"]>["transitions"] = [];
		const readFailures: NonNullable<CertificateResult["lifecycle"]>["readFailures"] = [];
		let lastRead: CertificateLifecycle | undefined;
		let lastConfirmed: CertificateLifecycle | undefined;
		let stageSince = 0;
		let observations = 0;
		const elapsed = () => Math.max(0, Math.round((this.#now() - start) / 1000));
		let result: CertificateResult = {
			status: "unavailable",
			target,
			attempts: 0,
			elapsedSeconds: 0,
			requests,
			timeline,
			next: "Check the active XC login profile and retry.",
		};
		const read: CertificateRequest = async (path, readSignal, payload) => {
			if (!this.#current(admission)) throw new Error("The active XC scope changed.");
			readSignal.throwIfAborted();
			const response = await request(path, readSignal, payload);
			requests.push({ requestId: response.requestId, status: response.status });
			readSignal.throwIfAborted();
			if (!this.#current(admission)) throw new Error("The active XC scope changed.");
			return response;
		};
		const withLifecycle = (current: CertificateResult): CertificateResult => {
			const observed = lastRead?.stage === "api_error" ? (lastConfirmed ?? lastRead) : lastRead;
			if (!observed) return current;
			return {
				...current,
				lifecycle: {
					...observed,
					stageElapsedSeconds: observed === lastConfirmed ? elapsed() - stageSince : 0,
					findings: [...observed.findings, ...deliveryFindings(current)],
					nextAction: current.next,
					transitions: [...transitions],
					readFailures: [...readFailures],
					lastRead: observed !== lastRead ? lastRead : undefined,
					delivery: tlsCoverage(current.tls),
					dnsInfo: current.dns?.xcInfo,
				},
			};
		};
		const finish = async () => {
			result = {
				...result,
				attempts: observations,
				elapsedSeconds: elapsed(),
				requests: [...requests],
				timeline: [...timeline],
			};
			if (signal?.aborted || !this.#current(admission))
				result = {
					status: "cancelled",
					target,
					attempts: observations,
					elapsedSeconds: elapsed(),
					requests: [],
					timeline: [],
					next: "Start a new check in the intended XC scope.",
				};
			if (result.status !== "cancelled") result = withLifecycle(result);
			await progress?.(result);
			return result;
		};
		try {
			while (this.#now() - start < budgetMs) {
				const attempt = AbortSignal.any([bounded, AbortSignal.timeout(maximumCheckMs)]);
				const xc = await read(target.path, attempt).catch(() => undefined);
				observations++;
				bounded.throwIfAborted();
				if (!this.#current(admission)) return finish();
				const status = xc?.status ?? 0;
				const resource = status === 200 ? jsonFields(xc?.body) : undefined;
				const certificate = observeCertificate(target, resource, {
					expectedUid: reference.binding?.uid ?? reference.expectedUid,
					verificationCheck: true,
					requestId: xc?.requestId,
					status,
					retryAfter: xc?.retryAfter,
				});
				lastRead = certificate?.lifecycle;
				const state = certificate?.observations[0]?.value;
				const time = elapsed();
				if (status !== 200) {
					readFailures.push({ status, elapsedSeconds: time, requestId: xc?.requestId });
				}
				const stateLabel =
					status !== 200
						? `XC HTTP ${status || "unavailable"}`
						: (lastRead?.rawState ?? certificate?.reason ?? "Certificate state unavailable");
				if (timeline.at(-1)?.state !== stateLabel) timeline.push({ elapsedSeconds: time, state: stateLabel });
				const base = {
					target,
					attempts: observations,
					elapsedSeconds: time,
					requests,
					timeline,
					certificate,
					tlsHistory: tlsHistory.length ? [...tlsHistory] : undefined,
				};
				const verified = bind(target, certificate?.uid, resource);
				if (
					reference.binding &&
					(status === 404 || (status === 200 && (!verified || !sameBinding(reference.binding, verified))))
				) {
					result = {
						...base,
						status: "changed",
						next: "The earlier certificate cannot be verified. Check the replacement in a fresh session.",
					};
					return finish();
				}
				if (certificate?.uid && lastRead?.rawState && lastRead.stage !== "unrecognized") {
					if (transitions.at(-1)?.rawState !== lastRead.rawState) {
						stageSince = time;
						transitions.push({
							rawState: lastRead.rawState,
							stage: lastRead.stage,
							elapsedSeconds: time,
							requestId: xc?.requestId,
						});
					}
					lastConfirmed = lastRead;
				}
				if (lastRead?.stage === "disabled" || lastRead?.stage === "not_applicable") {
					result = { ...base, status: "unavailable", next: lastRead.nextAction };
					return finish();
				}
				if (!verified || !certificate || certificate.status === "unknown") {
					const retryRead = canRetry(status);
					result =
						retryRead && lastConfirmed && result.certificate?.lifecycle === lastConfirmed
							? {
									...result,
									attempts: observations,
									elapsedSeconds: time,
									next:
										result.status === "valid"
											? "An earlier XC read confirmed issuance. The job will retry the named read before probing TLS."
											: "The named read failed. The job will retry within its original budget.",
								}
							: {
									...base,
									status: "unavailable",
									next: "Read the named load balancer in the intended XC scope.",
								};
					if (!retryRead) return finish();
				} else {
					reference.binding ??= verified;
					if (certificate.status === "valid") {
						const tls = await (this.deps.tls ?? verifyCertificateTls)(
							verified.domains,
							verified.publicPort,
							attempt,
						).catch(() =>
							verified.domains.map(host => ({
								host,
								status: "skipped" as const,
								reason: "TLS evidence unavailable within the check budget",
								retryable: attempt.aborted && !bounded.aborted,
							})),
						);
						if (tls.some(row => row.status === "failed") && confirmedEmptyServingRoutes(resource)) {
							certificate.lifecycle.findings.push(
								"The named configuration has no explicit serving route or default origin pool. A static response is a candidate repair.",
							);
						}
						tlsHistory.push({ elapsedSeconds: elapsed(), targets: tls });
						const retryTls = minutes > 0 && shouldRetryCertificateTls(tls);
						result = {
							...base,
							status: "valid",
							tls,
							tlsHistory: [...tlsHistory],
							next: retryTls
								? "XC confirmed issuance. The job will retry public TLS after rechecking the listener."
								: "XC confirmed issuance. Live TLS observations are reported separately.",
						};
						if (!retryTls) return finish();
					} else {
						if (state && (certificateRateLimited.has(state) || certificateErrors.has(state))) {
							result = {
								...base,
								status: certificateRateLimited.has(state) ? "ca_rate_limit" : "certificate_error",
								next: certificate.recheck.guidance,
							};
							return finish();
						}
						result = {
							...base,
							status: "pending",
							next: pendingCertificateStates.has(state ?? "")
								? certificate.lifecycle.nextAction
								: "Read the named load balancer again.",
						};
						if (state && certificateDnsWaiting.has(state)) {
							const diagnosed = await this.#diagnose(
								read,
								verified,
								admission,
								certificate,
								knownIssuer(resource),
								attempt,
							).catch(() => undefined);
							if (diagnosed) result = { ...result, ...diagnosed };
							else result.next = "XC is waiting for DNS. DNS evidence was unavailable within the check budget.";
							if (result.status === "dns_action") return finish();
						}
					}
				}
				if (!minutes) return finish();
				const delay = retryDelay(xc?.retryAfter, this.#wallNow());
				const remaining = budgetMs - (this.#now() - start);
				await progress?.(
					withLifecycle({ ...result, requests: [...requests], timeline: [...timeline] }),
					delay < remaining ? this.#wallNow() + delay : undefined,
				);
				await this.#pause(Math.max(0, Math.min(delay, remaining)), bounded);
				if (delay >= remaining) break;
			}
		} catch {
			if (!bounded.aborted && this.#current(admission))
				result = {
					...result,
					status: "unavailable",
					next: "Certificate verification could not complete. Check the named object again.",
				};
		}
		if (result.status === "pending")
			result = {
				...result,
				status: "deadline",
				next: "XC still reported pending issuance. Start a new check when ready.",
			};
		if (result.status === "valid") {
			result.next =
				"XC confirmed issuance. Public TLS verification remained incomplete at the job deadline. Check the public listener and run a fresh certificate check.";
		}
		return finish();
	}

	async #diagnose(
		read: CertificateRequest,
		binding: Binding,
		admission: Admission,
		certificate: CertificateProvisioning,
		issuer: string | undefined,
		signal: AbortSignal,
	): Promise<Partial<CertificateResult>> {
		const dns = this.#dns(signal);
		const owners = challengeOwners(binding);
		const records = certificate.dnsRecords.filter(record => owners.includes(dnsName(record.name)));
		const candidates = owners.flatMap<{ owner: string; record?: DnsRecord }>(owner => {
			const supplied = records.filter(record => dnsName(record.name) === owner);
			return supplied.length ? supplied.map(record => ({ owner, record })) : [{ owner, record: undefined }];
		});
		const [challenges, caa, xcInfo] = await Promise.all([
			Promise.all(
				candidates.slice(0, 12).map(async ({ owner, record }) => ({
					owner,
					record,
					evidence: await dns.challenge(owner, record?.type ?? "TXT", record?.value),
				})),
			),
			Promise.all(binding.domains.slice(0, 12).map(domain => dns.caa(domain, issuer))),
			read(`${binding.target.path}/get-dns-info`, signal)
				.then(response => {
					const info = jsonFields(jsonFields(response.body)?.dns_info);
					return {
						status: response.status,
						requestId: response.requestId,
						available: response.status === 200 && !!info,
						hostname: configuredDomain(info?.host_name) ? info.host_name : undefined,
						addresses: Array.isArray(info?.dns_info)
							? [
									...new Set(
										info.dns_info.slice(0, 24).flatMap(entry => {
											const row = jsonFields(entry);
											return [row?.ip_address, row?.ipv6_address].filter(
												(address): address is string => typeof address === "string" && isIP(address) !== 0,
											);
										}),
									),
								]
							: [],
					};
				})
				.catch(() => undefined),
		]);
		const proposals: DnsProposal[] = [];
		for (const { record, evidence } of challenges) {
			if (
				!record ||
				!evidence.canPropose ||
				!evidence.authority ||
				records.filter(candidate => dnsName(candidate.name) === dnsName(record.name)).length !== 1
			)
				continue;
			const found = await inspectDnsChange(read, dns, record, evidence, signal).catch(() => undefined);
			if (found?.state !== "missing") continue;
			const proposal = { ...found.record, id: crypto.randomUUID() };
			retain(this.#proposals, proposal.id, { proposal, handoff: { binding, admission }, created: this.#wallNow() });
			proposals.push(proposal);
		}
		const action =
			caa.some(policy => policy.status === "restricted") ||
			challenges.some(
				({ record, evidence }) =>
					["wrong_record", "dnssec_error"].includes(evidence.status) ||
					(record && ["nxdomain", "nodata"].includes(evidence.status) && !evidence.cnameVerified),
			);
		return {
			...(action && {
				status: "dns_action",
				next: proposals.length
					? "Review the exact DNS proposal before approving a change."
					: "Review the DNS observations and address the confirmed restriction or record discrepancy with the authoritative DNS provider.",
			}),
			...(!action &&
				records.length > 0 && {
					next: "Review the DNS observations while XC continues validation.",
				}),
			...(!action &&
				!records.length && {
					next: "XC supplied no challenge record. Review observed delegation and CAA while XC continues validation.",
				}),
			dns: { challenges, caa, observations: dns.observations, xcInfo },
			proposals,
		};
	}

	async apply(snapshot: ContextExecutionSnapshot, id: string, signal?: AbortSignal) {
		const stored = this.#proposals.get(id);
		if (
			!stored ||
			!this.#matches(stored.handoff.admission, this.#admission(snapshot)) ||
			!this.#current(stored.handoff.admission) ||
			this.#wallNow() - stored.created > proposalLifetimeMs
		)
			throw new Error("DNS proposal unavailable or expired. Run a fresh certificate check.");
		const human = this.session.getActiveHumanInput?.();
		if (!human || human.timestamp < stored.created || human.text.trim() !== `Approve DNS proposal ${id}`)
			throw new Error("Explicit human confirmation of this exact DNS proposal is required.");
		if (stored.applying) throw new Error("This DNS proposal is already being applied.");
		const request = this.#request(snapshot);
		stored.applying = true;
		const { binding, admission } = stored.handoff;
		const proposal = stored.proposal;
		const bounded = AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]);
		const requests: CertificateResult["requests"] = [];
		const read: CertificateRequest = async (path, readSignal, payload) => {
			if (!this.#current(admission)) throw new Error("The active XC scope changed.");
			readSignal.throwIfAborted();
			const response = await request(path, readSignal, payload);
			requests.push({ requestId: response.requestId, status: response.status });
			readSignal.throwIfAborted();
			if (!this.#current(admission)) throw new Error("The active XC scope changed.");
			return response;
		};
		try {
			const xc = await read(binding.target.path, bounded);
			const resource = xc.status === 200 ? jsonFields(xc.body) : undefined;
			const certificate = observeCertificate(binding.target, resource, { expectedUid: binding.uid });
			const current = bind(binding.target, certificate?.uid, resource);
			const record = certificate?.dnsRecords.find(
				record =>
					dnsName(record.name) === proposal.owner &&
					record.type === proposal.type &&
					record.value === proposal.value,
			);
			if (
				!current ||
				!sameBinding(binding, current) ||
				!record ||
				certificate?.dnsRecords.filter(record => dnsName(record.name) === proposal.owner).length !== 1
			)
				throw new Error("The load balancer or challenge changed. Run a fresh check and review a new proposal.");
			const dns = this.#dns(bounded);
			const evidence = await dns.challenge(proposal.owner, proposal.type, proposal.value);
			const found = await inspectDnsChange(read, dns, record, evidence, bounded);
			const { id: _id, ...exact } = proposal;
			if (!found || JSON.stringify(found.record) !== JSON.stringify(exact))
				throw new Error(
					"DNS ownership, group, record or delegation changed. Run a fresh check and review a new proposal.",
				);
			if (found.state === "present")
				return { configuration: "verified_noop", visibility: evidence.status, proposal, requests };
			if (found.state !== "missing" || !evidence.canPropose)
				throw new Error("The RRset is no longer confirmed missing. Review DNS before authorizing another change.");
			const groupPath = dnsGroupPath(proposal);
			const post = await read(groupPath, bounded, {
				dns_zone_name: proposal.zone,
				group_name: proposal.group,
				rrset: rrsetPayload(proposal),
			}).catch(() => undefined);
			const saved = await read(dnsRecordPath(proposal), bounded).catch(() => undefined);
			const matched = saved?.status === 200 && namedRrsetMatches(saved.body, proposal);
			const visibility =
				matched && this.#current(admission)
					? await this.#dns(bounded)
							.challenge(proposal.owner, proposal.type, proposal.value)
							.then(result => result.status)
							.catch(() => "unavailable")
					: "unavailable";
			return {
				configuration: matched
					? post && post.status < 300
						? "saved"
						: "matching_record_observed"
					: post && post.status >= 400 && post.status < 500
						? "rejected"
						: "unverified",
				visibility,
				proposal,
				requests,
			};
		} finally {
			this.#proposals.delete(id);
		}
	}
}

function dnsGroupPath({ zone, group }: DnsRecordChange) {
	return `/api/config/dns/namespaces/system/dns_zones/${zone}/rrsets/${group}`;
}

function dnsRecordPath(record: DnsRecordChange) {
	return `${dnsGroupPath(record)}/${record.relativeOwner}/${record.type}`;
}

function rrsetPayload({ ttl, type, relativeOwner, value }: DnsRecordChange) {
	return {
		ttl,
		...(type === "CNAME"
			? { cname_record: { name: relativeOwner, value } }
			: { txt_record: { name: relativeOwner, values: [value] } }),
	};
}

function recordValueMatches(rrset: unknown, { type, value, relativeOwner }: DnsRecordChange) {
	const fields = jsonFields(rrset);
	const record = jsonFields(fields?.[type === "TXT" ? "txt_record" : "cname_record"]);
	if (!record || record.name !== relativeOwner) return false;
	return type === "TXT"
		? Array.isArray(record.values) && record.values.includes(value)
		: typeof record.value === "string" && dnsName(record.value) === dnsName(value);
}

function namedRrsetMatches(body: unknown, proposal: DnsRecordChange) {
	const fields = jsonFields(body);
	return (
		fields?.dns_zone_name === proposal.zone &&
		fields.group_name === proposal.group &&
		fields.record_name === proposal.relativeOwner &&
		fields.type === proposal.type &&
		recordValueMatches(fields.rrset, proposal)
	);
}

async function inspectDnsChange(
	read: CertificateRequest,
	dns: CertificateDnsChecks,
	record: DnsRecord,
	evidence: Challenge,
	signal: AbortSignal,
) {
	const authority = evidence.authority;
	const owner = dnsName(record.name);
	if (
		!authority ||
		!configuredDomain(authority.zone) ||
		!owner.endsWith(`.${authority.zone}`) ||
		(record.type === "CNAME" && !configuredDomain(record.value)) ||
		(record.type === "TXT" && !/^[a-zA-Z0-9_-]{1,255}$/.test(record.value))
	)
		return;
	const zone = authority.zone;
	const response = await read(`/api/config/dns/namespaces/system/dns_zones/${zone}`, signal);
	const body = response.status === 200 ? jsonFields(response.body) : undefined;
	const metadata = jsonFields(body?.metadata);
	const zoneUid = mutationUid(body);
	const primary = jsonFields(jsonFields(body?.spec)?.primary);
	if (!zoneUid || metadata?.name !== zone || metadata.namespace !== "system" || !primary) return;
	const sets = Array.isArray(body?.status)
		? body.status.flatMap(status => {
				const servers = jsonFields(jsonFields(status)?.verification_status)?.volterra_nameservers;
				return Array.isArray(servers) && servers.length && servers.every(configuredDomain)
					? [servers.map(dnsName)]
					: [];
			})
		: [];
	if (
		!sets.length ||
		!sets.every(set => sameValues(set, authority.servers)) ||
		!(await dns.parentDelegates(authority))
	)
		return;
	const groups = Array.isArray(primary.rr_set_group) ? primary.rr_set_group.map(jsonFields) : [];
	const eligible = groups.flatMap(group => {
		const name = jsonFields(group?.metadata)?.name;
		return typeof name === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(name) && !name.startsWith("x-ves-io-")
			? [name]
			: [];
	});
	if (eligible.length !== 1) return;
	const relativeOwner = owner.slice(0, -zone.length - 1);
	const proposal: DnsRecordChange = {
		zone,
		zoneUid,
		group: eligible[0]!,
		owner,
		relativeOwner,
		type: record.type,
		value: record.value,
		ttl: 300,
	};
	const rrsets = [primary.default_rr_set_group, ...groups.map(group => group?.rr_set)].flatMap(value =>
		Array.isArray(value) ? value : [],
	);
	const atOwner = rrsets.filter(entry =>
		Object.values(jsonFields(entry) ?? {}).some(value => {
			const name = jsonFields(value)?.name;
			return typeof name === "string" && [owner, relativeOwner].includes(dnsName(name));
		}),
	);
	const named = await read(dnsRecordPath(proposal), signal);
	if (
		named.status === 200 &&
		namedRrsetMatches(named.body, proposal) &&
		atOwner.every(rrset => recordValueMatches(rrset, proposal))
	)
		return { state: "present", record: proposal } as const;
	if (named.status === 404 && !atOwner.length) return { state: "missing", record: proposal } as const;
	return { state: "conflict", record: proposal } as const;
}
