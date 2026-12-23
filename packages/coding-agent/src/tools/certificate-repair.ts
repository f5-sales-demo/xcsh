import { isDeepStrictEqual } from "node:util";
import { jsonFields, mutationUid } from "@f5-sales-demo/pi-resource-management";
import {
	createBody,
	type MutationContract,
	mutationContract,
	resolveSchema,
	selectedMember,
	validateBody,
} from "../internal-urls/immutable-selection";
import { configuredDomain } from "../services/certificate-dns";
import type { CertificateRequest, Target } from "./certificate-workflow";
import type { loadCertificateReplacement } from "./xcsh-api-replacement";

type Fields = Record<string, unknown>;
export type RepairIntent =
	| { kind: "static_response"; path: string; statusCode: number; body: string }
	| { kind: "public_port"; port: number }
	| { kind: "publish" }
	| { kind: "automatic_https"; port: number; recreate?: boolean }
	| { kind: "resume" | "restore"; replacementId: string };

type RepairChange = { field: string; before?: unknown; after?: unknown };
type RepairPreview = {
	id: string;
	tenant: string;
	namespace: string;
	name: string;
	uid: string;
	resourceVersion: string;
	hostnames: string[];
	changes: RepairChange[];
	evidence: string;
	impact: string;
	exposure: string;
	approval: string;
	strategy: "in_place" | "recreate" | "resume" | "restore";
	replacementId?: string;
};
type Verification = { issuance: string; publicTls: string };
type RepairOutcome = Verification & {
	configuration: "saved" | "matching_configuration_observed" | "rejected" | "unverified" | "replacement_pending";
	requests: { method: string; path: string; status: number; requestId?: string }[];
	replacementId?: string;
	replacementStage?: string;
	replacementCode?: string;
};
type Preparation = {
	contract: MutationContract;
	before: Fields;
	after: Fields;
	originalCreate?: Fields;
	recovery?: { expectedAbsent: boolean; stage: string; restoring?: boolean };
};
type Entry = {
	preview: RepairPreview;
	created: number;
	state: "proposed" | "applying" | "finished";
	prepared?: Preparation;
	outcome?: RepairOutcome;
};

const lifetimeMs = 15 * 60_000;
const publicVip = "advertise_on_public_default_vip";
const alternativeExposures = [
	"advertise_custom",
	"advertise_dualstack_on_public",
	"advertise_on_public",
	"advertise_on_public_default_dualstack_vip",
	"advertise_on_public_default_ipv6_vip",
	"advertise_v6_on_public",
	"do_not_advertise",
];

export function writableRepairConfig(resource: Fields, contract: MutationContract, create = false) {
	const source = jsonFields(resource[create ? "create_form" : "replace_form"]) ?? resource;
	const projected = jsonFields(createBody(source, create ? contract.createSchema : contract.schema, contract.spec));
	if (!projected || !jsonFields(projected.spec) || !jsonFields(projected.metadata)) {
		throw new Error("XC did not supply recoverable writable load balancer configuration.");
	}
	delete projected.resource_version;
	return projected;
}

export function repairIdentity(resource: Fields | undefined, target: Target) {
	const meta = jsonFields(resource?.metadata);
	const system = jsonFields(resource?.system_metadata);
	const version =
		resource?.resource_version ?? system?.resource_version ?? jsonFields(resource?.replace_form)?.resource_version;
	const uid = mutationUid(resource);
	if (
		meta?.name !== target.name ||
		meta.namespace !== target.namespace ||
		!uid ||
		typeof version !== "string" ||
		!version
	) {
		throw new Error("Named readback did not establish the load balancer UID and resource version.");
	}
	return { uid, resourceVersion: version };
}

function validPort(port: number) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Provide a port from 1 to 65535.");
	return port;
}

function planChange(spec: Fields, intent: Exclude<RepairIntent, { replacementId: string }>) {
	const automatic = jsonFields(spec.https_auto_cert);
	const publicDefault = !!jsonFields(spec[publicVip]) && !alternativeExposures.some(key => jsonFields(spec[key]));
	const changes: RepairChange[] = [];
	const set = (key: string, value: unknown, displayBefore = spec[key], displayAfter = value) => {
		if (isDeepStrictEqual(spec[key], value)) return;
		changes.push({ field: `spec.${key}`, before: displayBefore, after: displayAfter });
		if (value === undefined) delete spec[key];
		else spec[key] = value;
	};

	if (intent.kind === "public_port") {
		if (!automatic || !publicDefault || automatic.port_ranges != null) {
			throw new Error(
				"Port correction requires an automatic HTTPS listener on the public default VIP with a single port.",
			);
		}
		const port = validPort(intent.port);
		const previous = automatic.port || 443;
		if (previous !== port) {
			spec.https_auto_cert = { ...automatic, port };
			changes.push({ field: "spec.https_auto_cert.port", before: previous, after: port });
		}
		return {
			changes,
			evidence: `Named configuration advertises automatic HTTPS on port ${previous}.`,
			impact: "Clients using the previous port may lose access.",
			exposure: "Public default VIP",
		};
	}

	if (intent.kind === "static_response") {
		if (
			!automatic ||
			!publicDefault ||
			!Array.isArray(spec.routes ?? []) ||
			!/^(?:\/[a-z0-9._~!$&'()*+,;=:@%/-]*)$/i.test(intent.path) ||
			intent.path.length > 512 ||
			!Number.isInteger(intent.statusCode) ||
			intent.statusCode < 200 ||
			intent.statusCode > 599 ||
			typeof intent.body !== "string" ||
			Buffer.byteLength(intent.body) > 4096
		) {
			throw new Error(
				"Provide an exact static response path, HTTP status and body up to 4096 bytes for a public automatic HTTPS listener.",
			);
		}
		const routes = (spec.routes ?? []) as unknown[];
		if (routes.length || (Array.isArray(spec.default_route_pools) && spec.default_route_pools.length)) {
			throw new Error(
				"The load balancer already has serving routes or default origin pools. Review the routing order before editing it.",
			);
		}
		const route = {
			direct_response_route: {
				path: { path: intent.path },
				http_method: "GET",
				route_direct_response: {
					response_code: intent.statusCode,
					response_body_encoded: `string:///${Buffer.from(intent.body).toString("base64")}`,
				},
			},
		};
		spec.routes = [route];
		changes.push({
			field: "spec.routes",
			before: routes,
			after: [{ path: intent.path, method: "GET", statusCode: intent.statusCode, body: intent.body }],
		});
		return {
			changes,
			evidence: "The writable configuration has no explicit routes or default origin pools.",
			impact: "The specified GET path returns the approved static response on every configured hostname.",
			exposure: "Public default VIP",
		};
	}

	if (intent.kind === "publish") {
		const prior = alternativeExposures.filter(key => jsonFields(spec[key]));
		if (
			!automatic ||
			prior.length !== 1 ||
			!["do_not_advertise", "advertise_custom"].includes(prior[0]!) ||
			publicDefault ||
			jsonFields(spec[publicVip])
		) {
			throw new Error(
				"Publishing requires an automatic HTTPS listener with an unambiguous custom or unadvertised exposure.",
			);
		}
		set(prior[0]!, undefined, spec[prior[0]!]);
		set(publicVip, {});
		return {
			changes,
			evidence: `The named writable configuration selects ${prior[0]}.`,
			impact:
				"Requests can reach all configured hostnames from the internet. Existing custom advertisement is removed.",
			exposure: "Public default VIP",
		};
	}

	const modes = ["https", "http"].filter(key => jsonFields(spec[key]));
	if (automatic || modes.length !== 1)
		throw new Error("Conversion requires a verified HTTP or custom HTTPS listener.");
	const mode = modes[0]!;
	const previous = jsonFields(spec[mode])!;
	// Preview all public listener settings while excluding certificate material.
	const { certificates, tls_cert_params, ...previousSettings } = previous;
	set(mode, undefined, {
		...previousSettings,
		...(certificates !== undefined && { certificates }),
		...(tls_cert_params !== undefined && { tls_cert_params: "custom TLS parameters removed" }),
	});
	set("https_auto_cert", { port: validPort(intent.port) });
	return {
		changes,
		evidence: `The writable configuration selects ${mode}, an immutable listener type.`,
		impact:
			"Same-name recreation causes downtime, can change UID or VIP, and uses an unconditional DELETE with a residual race after the final read.",
		exposure: publicDefault ? "Public default VIP" : "Existing advertisement",
	};
}

type Dependencies = {
	tenant: string;
	now: () => number;
	human: () => { text: string; timestamp: number } | undefined;
	request: CertificateRequest;
	verify: (target: Target, uid: string, signal: AbortSignal) => Promise<Verification>;
	loadReplacement?: (target: Target, id: string) => ReturnType<typeof loadCertificateReplacement>;
	recreate?: (
		target: Target,
		preview: RepairPreview,
		prepared: Preparation,
		signal: AbortSignal,
	) => Promise<RepairOutcome>;
};

export class CertificateRepairs {
	readonly #entries = new Map<string, Entry>();

	constructor(private readonly deps: Dependencies) {}

	async propose(target: Target, intent: RepairIntent, signal?: AbortSignal) {
		const { API_SPEC_DATA } = require("../internal-urls/api-spec-index.generated") as {
			API_SPEC_DATA: Readonly<Record<string, unknown>>;
		};
		const contract = mutationContract(API_SPEC_DATA, "PUT", target.path);
		if (!contract) throw new Error("The pinned XC schema did not establish a load balancer mutation contract.");
		const bounded = AbortSignal.any([AbortSignal.timeout(25_000), ...(signal ? [signal] : [])]);
		if ("replacementId" in intent) return this.#proposeRecovery(target, contract, intent, bounded);
		const xc = await this.deps.request(target.path, bounded);
		const source = xc.status === 200 ? jsonFields(xc.body) : undefined;
		if (!source) throw new Error(`Named load balancer GET returned HTTP ${xc.status}.`);
		const identity = repairIdentity(source, target);
		const before = writableRepairConfig(source, contract);
		const metadata = jsonFields(before.metadata);
		if (metadata?.name !== target.name || metadata.namespace !== target.namespace) {
			throw new Error("The writable load balancer form disagrees with the named resource.");
		}
		const after = structuredClone(before);
		const spec = jsonFields(after.spec)!;
		if (!Array.isArray(spec.domains) || !spec.domains.length || !spec.domains.every(configuredDomain)) {
			throw new Error("The named load balancer did not establish its configured hostnames.");
		}
		const hostnames = [...spec.domains] as string[];
		const plan = planChange(spec, intent);
		if (!plan.changes.length) throw new Error("The requested configuration is already present.");
		const recreate = contract.groups.some(group => selectedMember(before, group) !== selectedMember(after, group));
		let originalCreate: Fields | undefined;
		if (recreate) {
			if (intent.kind !== "automatic_https" || !intent.recreate || !this.deps.recreate) {
				throw new Error(
					"This listener type is immutable. Request same-name recreation explicitly after reviewing the downtime and UID or VIP change.",
				);
			}
			originalCreate = writableRepairConfig(source, contract, true);
			const restoreErrors = validateBody(originalCreate, contract.createSchema, contract.spec);
			const originalSpec = jsonFields(originalCreate.spec);
			const originalMeta = jsonFields(originalCreate.metadata);
			if (
				!isDeepStrictEqual(originalSpec?.domains, hostnames) ||
				originalMeta?.name !== target.name ||
				originalMeta.namespace !== target.namespace ||
				contract.groups.some(group => selectedMember(originalCreate!, group) !== selectedMember(before, group))
			) {
				throw new Error("The original create form does not establish the same listener and domains.");
			}
			if (restoreErrors.length)
				throw new Error("The original listener cannot be reconstructed from its writable configuration.");
		} else {
			const token = jsonFields(
				jsonFields(resolveSchema(contract.schema, contract.spec).properties)?.resource_version,
			);
			const concurrency = jsonFields(token?.["x-f5xc-concurrency-token"]);
			if (
				concurrency?.server_assigned !== true ||
				!Array.isArray(concurrency.echo_on_operations) ||
				!concurrency.echo_on_operations.includes("replace")
			) {
				throw new Error("The pinned XC schema does not establish a supported write precondition.");
			}
		}
		const projected = createBody(after, contract.schema, contract.spec);
		if (!isDeepStrictEqual(projected, after) || validateBody(after, contract.schema, contract.spec).length) {
			throw new Error("The repair cannot be represented in the pinned XC replace schema.");
		}
		const id = crypto.randomUUID();
		const approval = recreate ? `Approve destructive certificate repair ${id}` : `Approve certificate repair ${id}`;
		const preview: RepairPreview = {
			id,
			tenant: this.deps.tenant,
			namespace: target.namespace,
			name: target.name,
			...identity,
			hostnames,
			...plan,
			approval,
			strategy: recreate ? "recreate" : "in_place",
		};
		return this.#store(preview, { contract, before, after, originalCreate });
	}

	async #proposeRecovery(
		target: Target,
		contract: MutationContract,
		intent: Extract<RepairIntent, { replacementId: string }>,
		signal: AbortSignal,
	) {
		const existing = await this.deps.loadReplacement?.(target, intent.replacementId).catch(() => undefined);
		if (!existing?.original || !existing.desired || !this.deps.recreate) {
			throw new Error(
				"An unfinished certificate replacement with recoverable configuration was not found in this XC scope.",
			);
		}
		const { stage, original, desired } = existing;
		const restoring = intent.kind === "restore";
		if (!restoring && stage.restoring) throw new Error("A restoration is already in progress for this replacement.");
		const evidence = await this.deps.request(target.path, signal);
		const absent = evidence.status === 404;
		const resource = evidence.status === 200 ? jsonFields(evidence.body) : undefined;
		const canReconcileRestore = !!resource && stage.restoring && ["creating", "verifying"].includes(stage.stage);
		const canRestoreAbsent = absent && ["deleting", "absent", "creating"].includes(stage.stage);
		if ((!resource && !absent) || (restoring && !canRestoreAbsent && !canReconcileRestore)) {
			throw new Error(
				"The named GET cannot establish an eligible recovery state. Restoration requires a verified absent name.",
			);
		}
		const identity = absent
			? { uid: stage.originalUid, resourceVersion: stage.originalVersion }
			: repairIdentity(resource, target);
		const after = restoring ? original : desired;
		const before = resource ? writableRepairConfig(resource, contract) : {};
		const spec = jsonFields(after.spec)!;
		const hostnames = Array.isArray(spec.domains) ? spec.domains.filter(configuredDomain) : [];
		const id = crypto.randomUUID();
		const preview: RepairPreview = {
			id,
			tenant: this.deps.tenant,
			namespace: target.namespace,
			name: target.name,
			...identity,
			hostnames,
			strategy: intent.kind,
			replacementId: intent.replacementId,
			evidence: `Private replacement stage ${stage.stage}. Named XC GET returned HTTP ${evidence.status}.`,
			impact: restoring
				? "Recreate the saved original configuration on the absent name. The resource UID and VIP can change."
				: "Resume the approved replacement. A remaining original can be deleted, causing downtime and potentially changing the UID or VIP.",
			exposure: jsonFields(spec[publicVip]) ? "Public default VIP" : "Saved advertisement",
			changes: [
				{
					field: "spec.listener",
					before: absent ? "Name absent" : contract.groups.map(group => selectedMember(before, group)),
					after: contract.groups.map(group => selectedMember(after, group)),
				},
			],
			approval: `Approve certificate replacement ${intent.kind} ${id}`,
		};
		return this.#store(preview, {
			contract,
			before,
			after,
			recovery: { expectedAbsent: absent, stage: stage.stage, restoring: stage.restoring },
		});
	}

	#store(preview: RepairPreview, prepared: Preparation) {
		for (const [old, entry] of this.#entries) {
			if (entry.state !== "applying" && this.deps.now() - entry.created > lifetimeMs) this.#entries.delete(old);
		}
		if (this.#entries.size >= 100) throw new Error("The session has reached its certificate proposal limit.");
		this.#entries.set(preview.id, { preview, created: this.deps.now(), state: "proposed", prepared });
		return preview;
	}

	status(id: string) {
		const entry = this.#entries.get(id);
		if (!entry) return;
		return { preview: entry.preview, state: entry.state, outcome: entry.outcome };
	}

	async replacementStatus(target: Target, id: string) {
		const existing = await this.deps.loadReplacement?.(target, id).catch(() => undefined);
		if (!existing) throw new Error("Certificate replacement unavailable in this XC scope.");
		const { stage } = existing;
		return {
			id,
			namespace: stage.namespace,
			name: stage.name,
			stage: stage.stage,
			restoring: stage.restoring,
			uid: stage.newUid,
			issuance: stage.certificateState,
		};
	}

	#readback(resource: Fields, contract: MutationContract) {
		try {
			return writableRepairConfig(resource, contract);
		} catch {
			return undefined;
		}
	}

	async apply(id: string, signal?: AbortSignal): Promise<RepairOutcome> {
		const entry = this.#entries.get(id);
		if (!entry || this.deps.now() - entry.created > lifetimeMs)
			throw new Error("Certificate repair proposal unavailable or expired.");
		if (entry.state !== "proposed" || !entry.prepared)
			throw new Error("Certificate repair proposal was already used.");
		const { preview, prepared } = entry;
		const human = this.deps.human();
		if (!human || human.timestamp < entry.created || human.text.trim() !== preview.approval) {
			throw new Error("Exact human confirmation of this certificate repair is required.");
		}
		const bounded = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]);
		const target = {
			namespace: preview.namespace,
			name: preview.name,
			path: `/api/config/namespaces/${encodeURIComponent(preview.namespace)}/http_loadbalancers/${encodeURIComponent(preview.name)}`,
		};
		const requests: RepairOutcome["requests"] = [];
		const call = async (payload?: Fields) => {
			const method = payload ? "PUT" : "GET";
			const info: RepairOutcome["requests"][number] = { method, path: target.path, status: 0 };
			requests.push(info);
			const response = await this.deps.request(target.path, bounded, payload, payload ? "PUT" : undefined);
			info.status = response.status;
			info.requestId = response.requestId;
			return response;
		};
		entry.state = "applying";
		try {
			if (prepared.recovery) {
				entry.outcome = await this.deps.recreate!(target, preview, prepared, bounded);
				return entry.outcome;
			}
			const current = await call();
			const resource = current.status === 200 ? jsonFields(current.body) : undefined;
			const identity = repairIdentity(resource, target);
			if (
				identity.uid !== preview.uid ||
				identity.resourceVersion !== preview.resourceVersion ||
				!isDeepStrictEqual(writableRepairConfig(resource!, prepared.contract), prepared.before)
			) {
				throw new Error("The load balancer configuration or identity changed after approval preview.");
			}
			if (preview.strategy === "recreate") {
				const outcome = await this.deps.recreate!(target, preview, prepared, bounded);
				entry.outcome = { ...outcome, requests: [...requests, ...outcome.requests] };
				return entry.outcome;
			}
			const written = await call({ ...prepared.after, resource_version: preview.resourceVersion }).catch(
				() => undefined,
			);
			const observed = await call().catch(() => undefined);
			const readback = observed?.status === 200 ? jsonFields(observed.body) : undefined;
			const projectedReadback = readback && this.#readback(readback, prepared.contract);
			const match =
				readback &&
				mutationUid(readback) === preview.uid &&
				jsonFields(readback.metadata)?.name === preview.name &&
				jsonFields(readback.metadata)?.namespace === preview.namespace &&
				isDeepStrictEqual(projectedReadback, prepared.after);
			const configuration = match
				? written && written.status < 300
					? "saved"
					: "matching_configuration_observed"
				: written && written.status >= 400 && written.status < 500 && ![408, 429].includes(written.status)
					? "rejected"
					: "unverified";
			const verification = match
				? await this.deps
						.verify(target, preview.uid, bounded)
						.catch(() => ({ issuance: "unavailable", publicTls: "skipped" }))
				: { issuance: "unavailable", publicTls: "skipped" };
			entry.outcome = { configuration, ...verification, requests };
			return entry.outcome;
		} finally {
			entry.state = "finished";
			delete entry.prepared;
		}
	}
}
