import { isIP } from "node:net";
import { type ResourceClient, toManifest } from "@f5-sales-demo/pi-resource-management";
import { kindResolver } from "@f5-sales-demo/xcsh-f5-core";
import {
	auditEndpoint,
	auditListenerConfiguration,
	effectiveListenerPolicy,
	isDnsName,
	isHybridTlsGroup,
	isPublicAuditAddress,
	type ListenerMode,
	type LiveAudit,
	maxTlsAuditTargets,
	parseAuditEndpoint,
	resourceName,
	type Tls13Policy,
} from "./tls-audit";
import {
	approvedAddressExpiry,
	type ListenerApprovalScope,
	matchingListenerApprovals,
	readListenerApprovals,
} from "./tls-audit-approvals";

export type InventoryIntent = "list" | "assess" | "verify-public" | "verify-all" | "remaining" | "continue";
export const inventoryKinds = ["http_loadbalancer", "tcp_loadbalancer"] as const;
export type InventoryKind = (typeof inventoryKinds)[number];
type Spec = Record<string, unknown>;
type Transport = "https" | "tcp";
type Revision = { uid: string; version?: string };

export interface InventoryListener {
	name: string;
	kind?: InventoryKind;
	listener: ListenerMode | "tls_tcp" | "passthrough" | "disabled";
	policy?: string;
	tls13: Tls13Policy;
	fields?: { path: string; value: string }[];
	authorities?: InventoryTarget[];
	gaps?: string[];
	// Retain rendering for inventory reports in existing session journals.
	gap?: string;
	endpoint?: string;
	publicVip?: boolean;
}

export interface InventoryAudit {
	namespace: string;
	coverage: "observed" | "partial" | "unavailable";
	entries: InventoryListener[];
	gaps: string[];
}

export interface InventoryTarget {
	name: string;
	endpoint: string;
	kind: InventoryKind;
	protocol: Transport;
	publicVip: boolean;
	revision?: Revision;
}

export interface InventoryProbeBatch {
	publicOnly: boolean;
	targets: InventoryTarget[];
	remaining: InventoryTarget[];
	gaps: string[];
	scope?: string;
	kind?: InventoryKind;
}

export function unavailableInventory(namespace: string, gap: string): InventoryAudit {
	return { namespace, coverage: "unavailable", entries: [], gaps: [gap] };
}

function object(value: unknown): Spec | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) return value as Spec;
}

function portNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function explicitPorts(value: unknown, ranges: unknown, fallback: number | undefined, path: string, gaps: string[]) {
	if (value != null && ranges != null) {
		gaps.push(`${path} specifies conflicting port selectors.`);
		return [];
	}
	if (ranges == null) {
		const port = value ?? fallback;
		if (portNumber(port)) return [port];
		gaps.push(`${path} has no concrete listener port.`);
		return [];
	}
	const parts = typeof ranges === "string" ? ranges.split(",") : [];
	const ports = parts
		.map(part => (/^\d{1,5}$/.test(part.trim()) ? Number(part.trim()) : undefined))
		.filter(portNumber);
	if (!parts.length || parts.length !== ports.length)
		gaps.push(`${path}.port_ranges includes an unbound range or invalid port.`);
	return [...new Set(ports)].sort((a, b) => a - b);
}

const publicAdvertisements = [
	"advertise_on_public_default_vip",
	"advertise_on_public",
	"advertise_dualstack_on_public",
	"advertise_v6_on_public",
] as const;

function advertisedPorts(spec: Spec, ports: number[], gaps: string[]): Map<number, boolean> {
	const bindings = new Map(ports.map(port => [port, false]));
	const topLevel = [...publicAdvertisements, "advertise_custom", "do_not_advertise"].filter(key => spec[key] != null);
	if (topLevel.length > 1) {
		gaps.push("Listener advertising selectors conflict.");
		return new Map();
	}
	if (topLevel[0] === "do_not_advertise") {
		gaps.push("Listener is configured without advertising.");
		return new Map();
	}
	if (publicAdvertisements.some(key => object(spec[key]))) return new Map(ports.map(port => [port, true]));
	if (topLevel[0] !== "advertise_custom") return bindings;

	const places = object(spec.advertise_custom)?.advertise_where;
	if (!Array.isArray(places) || !places.length) {
		gaps.push("Custom advertising has no resolved listener bindings.");
		return new Map();
	}
	bindings.clear();
	for (const [index, raw] of places.entries()) {
		const site = object(raw);
		const path = `spec.advertise_custom.advertise_where[${index}]`;
		if (!site) {
			gaps.push(`${path} is unavailable.`);
			continue;
		}
		const choices = [
			...publicAdvertisements,
			"cloud_edge_segment",
			"segment",
			"site",
			"site_segment",
			"virtual_network",
			"virtual_site",
			"virtual_site_with_vip",
			"vk8s_service",
		].filter(key => object(site[key]));
		if (choices.length !== 1) {
			gaps.push(`${path} does not identify one advertising destination.`);
			continue;
		}
		const publicVip = publicAdvertisements.some(key => choices[0] === key);
		const bound =
			site.port == null && site.port_ranges == null
				? ports
				: explicitPorts(site.port, site.port_ranges, undefined, path, gaps);
		for (const port of bound) bindings.set(port, publicVip || bindings.get(port) === true);
	}
	return bindings;
}

function readRevision(resource: Spec, tenant: string | undefined): Revision | undefined {
	const system = object(resource.system_metadata);
	const version = resource.resource_version ?? system?.resource_version;
	if (tenant && system?.tenant === tenant && typeof system.uid === "string" && system.uid)
		return { uid: system.uid, version: typeof version === "string" && version ? version : undefined };
}

function configuredListener(
	resource: Spec,
	kind: InventoryKind,
	name: string,
	namespace: string,
	tenant?: string,
): InventoryListener {
	const { metadata, spec } = toManifest(resource, kind);
	const base = { name, kind, tls13: "unknown" as const };
	const unresolved = (gap: string): InventoryListener => ({ ...base, listener: "unknown", gaps: [gap] });
	if (metadata.name !== name || metadata.namespace !== namespace)
		return unresolved("Configuration response did not confirm this load balancer's identity.");
	if (metadata.disable === true)
		return { ...base, listener: "disabled", gaps: ["Load balancer is disabled in configuration."] };

	const gaps: string[] = [];
	const fields: NonNullable<InventoryListener["fields"]> = [];
	let protocol: Transport;
	let listener: InventoryListener["listener"];
	let policy: ReturnType<typeof effectiveListenerPolicy>;
	let portSource: Spec;
	if (kind === "http_loadbalancer") {
		const http = auditListenerConfiguration(spec, namespace);
		listener = http.mode;
		if (listener === "http") return { ...base, listener, tls13: "excluded", fields: http.evidence };
		if (!http.listenerResolved || (listener !== "https" && listener !== "https_auto_cert"))
			return unresolved("Configuration does not establish one HTTPS listener and certificate selector.");
		protocol = "https";
		portSource = object(spec[listener])!;
		policy = http.effectivePolicy;
		fields.push(...http.evidence);
		if (http.policyEvidence)
			fields.push({
				path: http.policyEvidence.path,
				value: `${http.policyEvidence.value} · ${http.policyEvidence.selection}`,
			});
	} else {
		const modes = ["tcp", "tls_tcp", "tls_tcp_auto_cert"].filter(mode => spec[mode] != null);
		if (modes.length !== 1 || !object(spec[modes[0]!]))
			return unresolved("Configuration does not establish one TCP listener mode.");
		const mode = modes[0]!;
		protocol = "tcp";
		portSource = spec;
		if (mode === "tcp") {
			listener = "passthrough";
			policy = { tls13: "unknown" };
			fields.push({ path: "spec.tcp", value: "Configured" });
			gaps.push("TCP passthrough does not establish XC TLS termination.");
		} else {
			const config = object(spec[mode])!;
			const variants = ["tls_cert_params", "tls_parameters"].filter(key => config[key] != null);
			if (mode === "tls_tcp" && (variants.length !== 1 || !object(config[variants[0]!])))
				return unresolved("Configuration does not establish one TCP TLS certificate selector.");
			const tls = mode === "tls_tcp" ? object(config[variants[0]!])! : config;
			const path = mode === "tls_tcp" ? `spec.${mode}.${variants[0]}.tls_config` : `spec.${mode}.tls_config`;
			policy = effectiveListenerPolicy(tls.tls_config);
			const selectors = Object.keys(object(tls.tls_config) ?? {});
			const selection = selectors.length === 1 ? `.${selectors[0]}` : "";
			fields.push({ path: path + selection, value: policy.policy ?? "Unresolved" });
			listener = "tls_tcp";
		}
	}

	const portKey = protocol === "https" ? "port" : "listen_port";
	const portPath = protocol === "https" ? `spec.${listener}` : "spec";
	const ports = explicitPorts(
		portSource[portKey],
		portSource.port_ranges,
		protocol === "https" ? 443 : undefined,
		portPath,
		gaps,
	);
	const bindings = advertisedPorts(spec, ports, gaps);
	fields.push({
		path: portSource.port_ranges == null ? `${portPath}.${portKey}` : `${portPath}.port_ranges`,
		value: ports.length ? ports.join(", ") : "Unresolved",
	});
	const domains = new Set<string>();
	for (const value of Array.isArray(spec.domains) ? spec.domains : []) {
		if (typeof value !== "string" || !isDnsName(value.replace(/^\*\./, ""))) {
			gaps.push("Configuration includes an invalid DNS name.");
			continue;
		}
		const host = value.toLowerCase().replace(/\.$/, "");
		if (host.startsWith("*.")) gaps.push(`${host} is a wildcard without a concrete configured hostname.`);
		else domains.add(host);
	}
	if (!domains.size && !gaps.length) gaps.push("Configuration has no concrete DNS hostname.");
	fields.push({ path: "spec.domains", value: [...domains].join(", ") || "No concrete name" });
	const revision = readRevision(resource, tenant);
	const authorities = [...domains].sort().flatMap(host =>
		[...bindings].map(([port, publicVip]) => ({
			name,
			kind,
			protocol,
			publicVip,
			revision,
			endpoint: `https://${host}:${port}`,
		})),
	);
	return { ...base, ...policy, listener, fields, authorities, gaps };
}

export async function auditInventory(
	client: Pick<ResourceClient, "get">,
	namespace: string,
	signal: AbortSignal,
	cancellation?: AbortSignal,
	tenant?: string,
): Promise<InventoryAudit> {
	const gaps: string[] = [];
	const interruptedRead = () =>
		cancellation?.aborted ? "Configuration read cancelled." : "Configuration read deadline reached.";
	const inventories = await Promise.all(
		inventoryKinds.map(async kind => {
			const resolved = kindResolver.resolveKind(kind);
			let result = await client.get(resolved, undefined, namespace);
			if (!signal.aborted && result.listIncomplete) {
				const refresh = await client.get(resolved, undefined, namespace);
				if (refresh.items) result = refresh;
			}
			const listGaps: string[] = [];
			const label = kind === "http_loadbalancer" ? "HTTP" : "TCP";
			if (!result.items)
				listGaps.push(
					signal.aborted
						? `${label} inventory · ${interruptedRead()}`
						: `${label} load balancer list failed (${result.error?.kind ?? "unavailable"}).`,
				);
			if (result.listIncomplete)
				listGaps.push(`${label} load balancer inventory remained incomplete after refresh.`);
			const names = new Set<string>();
			for (const item of result.items ?? []) {
				const { metadata } = toManifest(item ?? {}, kind);
				const name = metadata.name ?? item?.name;
				const itemNamespace = metadata.namespace ?? item?.namespace;
				if (!resourceName(name) || (itemNamespace != null && itemNamespace !== namespace)) {
					if (!listGaps.includes("Skipped records without a valid identity in the active namespace."))
						listGaps.push("Skipped records without a valid identity in the active namespace.");
				} else names.add(name);
			}
			return {
				available: !!result.items,
				listGaps,
				reads: [...names].sort().map(name => ({ name, kind, resolved })),
			};
		}),
	);
	const entries: InventoryListener[] = [];
	const pending = inventories.flatMap(inventory => inventory.reads);
	gaps.push(...inventories.flatMap(inventory => inventory.listGaps));
	const read = async ({ name, kind, resolved }: (typeof pending)[number]): Promise<InventoryListener> => {
		const failure = (gap: string): InventoryListener => ({
			name,
			kind,
			listener: "unknown",
			tls13: "unknown",
			gaps: [gap],
		});
		if (signal.aborted) return failure(interruptedRead());
		const result = await client.get(resolved, name, namespace);
		if (!result.resource)
			return failure(
				signal.aborted ? interruptedRead() : `Configuration read failed (${result.error?.kind ?? "unavailable"}).`,
			);
		return configuredListener(result.resource, kind, name, namespace, tenant);
	};
	for (let start = 0; start < pending.length; start += 8)
		entries.push(...(await Promise.all(pending.slice(start, start + 8).map(read))));

	const coverage = !inventories.some(inventory => inventory.available)
		? "unavailable"
		: gaps.length ||
				entries.some(
					entry =>
						entry.gaps?.length ||
						entry.listener === "unknown" ||
						(entry.listener !== "http" && entry.tls13 === "unknown"),
				)
			? "partial"
			: "observed";
	return { namespace, coverage, entries, gaps };
}

const identity = (target: InventoryTarget) => `${target.kind}/${target.name}/${target.endpoint}`;

export function planInventoryProbes(
	inventory: InventoryAudit,
	publicOnly: boolean,
	previous?: InventoryProbeBatch,
	scope?: string,
	kind?: InventoryKind,
): InventoryProbeBatch {
	const authorities = inventory.entries.flatMap(entry => entry.authorities ?? []);
	const owners = new Map<string, number>();
	for (const { endpoint } of authorities) owners.set(endpoint, (owners.get(endpoint) ?? 0) + 1);
	const targets = new Map<string, InventoryTarget>();
	const gaps: string[] = [];
	const terminating = inventory.entries.flatMap(entry =>
		entry.listener === "passthrough" ? [] : (entry.authorities ?? []),
	);
	for (const target of terminating) {
		if (kind && target.kind !== kind) continue;
		if (publicOnly && !target.publicVip) continue;
		if ((owners.get(target.endpoint) ?? 0) > 1)
			gaps.push(`${target.kind}/${target.name} · ${target.endpoint} has ambiguous listener ownership.`);
		else targets.set(identity(target), target);
	}
	if (previous) {
		const matching = new Map<string, InventoryTarget>();
		for (const item of previous.remaining) {
			const target = targets.get(identity(item));
			if (
				scope &&
				scope === previous.scope &&
				target?.revision?.version &&
				item.revision?.version &&
				target.revision.uid === item.revision.uid &&
				target.revision.version === item.revision.version &&
				target.publicVip === item.publicVip &&
				target.protocol === item.protocol
			)
				matching.set(identity(item), target);
			else
				gaps.push(
					`${item.kind}/${item.name} · ${item.endpoint} could not be resumed after scope or revision changed.`,
				);
		}
		return { publicOnly, scope, kind, targets: [...matching.values()], remaining: [], gaps };
	}
	return { publicOnly, scope, kind, targets: [...targets.values()], remaining: [], gaps };
}

export async function probeInventoryBatch(
	batch: InventoryProbeBatch,
	signal: AbortSignal,
	scope: Pick<ListenerApprovalScope, "apiOrigin" | "tenant" | "namespace">,
	cancellation?: AbortSignal,
): Promise<LiveAudit[]> {
	const results: LiveAudit[] = [];
	const { approvals, gap } =
		batch.publicOnly || !batch.targets.length ? { approvals: [], gap: undefined } : await readListenerApprovals();
	if (gap) batch.gaps.push(gap);
	const probe = async (target: InventoryTarget): Promise<LiveAudit> => {
		const { name, kind, protocol, publicVip, revision } = target;
		const endpoint = parseAuditEndpoint(target.endpoint);
		const addressApprovals =
			!batch.publicOnly && revision && scope.tenant
				? matchingListenerApprovals(approvals, {
						...scope,
						resourceUid: revision.uid,
						hostname: endpoint.host,
						port: endpoint.port,
					})
				: [];
		const identity = { resource: name, resourceKind: kind };
		if (!publicVip && !addressApprovals.length)
			return {
				...identity,
				scope: "Client to listener",
				target: endpoint.authority,
				coverage: "unavailable",
				resolved: 0,
				addresses: [],
				gaps: ["Private listener has no matching unexpired approval."],
			};
		const result = await auditEndpoint(endpoint, "Client to listener", false, signal, cancellation, {
			listener: {
				protocol,
				authorize: answer => {
					if (isIP(answer.address) !== answer.family) return;
					if (publicVip && isPublicAuditAddress(answer)) return {};
					const expiresAt = approvedAddressExpiry(addressApprovals, answer);
					if (expiresAt !== undefined) return { expiresAt };
				},
			},
		});
		return { ...result, ...identity };
	};
	const pending = batch.targets;
	batch.targets = [];
	for (let start = 0; start < pending.length && !signal.aborted; start += maxTlsAuditTargets) {
		const wave = pending.slice(start, start + maxTlsAuditTargets);
		for (let offset = 0; offset < wave.length && !signal.aborted; offset += 3) {
			const active = wave.slice(offset, offset + 3);
			const completed = await Promise.all(active.map(probe));
			results.push(...completed);
			for (const [index, observation] of completed.entries()) {
				if (observation.interrupted) batch.remaining.push(active[index]!);
				else batch.targets.push(active[index]!);
			}
		}
	}
	const handled = new Set([...batch.targets, ...batch.remaining].map(identity));
	batch.remaining.push(...pending.filter(target => !handled.has(identity(target))));
	if (batch.remaining.length && signal.aborted)
		batch.gaps.push(
			cancellation?.aborted ? "Listener verification cancelled." : "Listener verification deadline reached.",
		);
	return results;
}

type Verdict = "yes" | "no" | "unverified";
type Observation = { verdict: Verdict; reason: string };

function describeAddress(address: LiveAudit["addresses"][number], protocol: Transport): Observation {
	const rows = address.handshakes;
	const hybrid = rows.find(
		row =>
			row.status === "negotiated" &&
			row.protocol === "TLSv1.3" &&
			isHybridTlsGroup(row.group) &&
			row.certificateValidation === "verified" &&
			(protocol === "https" ? row.httpsStatus !== undefined : !row.certificateRequested),
	);
	if (hybrid)
		return {
			verdict: "yes",
			reason: `TLS 1.3 ${hybrid.group}, verified certificate${hybrid.httpsStatus === undefined ? "" : `, HTTPS ${hybrid.httpsStatus}`}`,
		};
	const protocolRow = rows.find(row => row.offer === "TLS 1.3");
	if (protocolRow?.status === "rejected" && protocolRow.alert === 70)
		return { verdict: "no", reason: "Peer rejected TLS 1.3 with a protocol-version alert" };
	const rejectedOffers = new Set(
		rows
			.filter(
				row =>
					isHybridTlsGroup(row.offer) &&
					row.status === "rejected" &&
					!row.certificateRequested &&
					[40, 47, 71].includes(row.alert ?? 0),
			)
			.map(row => row.offer),
	);
	if (protocolRow?.status === "negotiated" && rejectedOffers.size === 3)
		return { verdict: "no", reason: "Peer accepted TLS 1.3 and rejected all supported hybrid offers" };
	const failedCertificate = rows.find(
		row => row.certificateValidation && !["verified", "chain truncated"].includes(row.certificateValidation),
	);
	if (failedCertificate)
		return { verdict: "no", reason: `Certificate validation failed (${failedCertificate.certificateValidation})` };
	if (rows.some(row => row.clientCertificate === "required"))
		return { verdict: "unverified", reason: "Peer requires a client certificate (mTLS)" };
	if (rows.some(row => row.certificateRequested) && protocol === "tcp")
		return {
			verdict: "unverified",
			reason: "Peer requested a client certificate and acceptance could not be verified",
		};
	if (rows.some(row => row.certificateValidation === "chain truncated"))
		return { verdict: "unverified", reason: "Served certificate chain exceeded the inspection limit" };
	if (rows.some(row => isHybridTlsGroup(row.group) && row.certificateValidation === "verified"))
		return {
			verdict: "unverified",
			reason: "Hybrid TLS and the certificate verified, but no HTTPS response was observed",
		};
	return {
		verdict: "unverified",
		reason: `TLS verification incomplete (${[...new Set(rows.map(row => row.status))].join(", ") || "no handshake result"})`,
	};
}

export function inventoryResourceVerdict(entry: InventoryListener, live: LiveAudit[], batch?: InventoryProbeBatch) {
	// Journals written before per-authority inventory stored only the first endpoint.
	const targets: InventoryTarget[] =
		entry.authorities ??
		(entry.endpoint
			? [
					{
						name: entry.name,
						endpoint: entry.endpoint,
						kind: entry.kind ?? "http_loadbalancer",
						protocol: entry.kind === "tcp_loadbalancer" ? "tcp" : "https",
						publicVip: entry.publicVip ?? false,
					},
				]
			: []);
	const authorities = targets.map(target => {
		const { authority, host, port } = parseAuditEndpoint(target.endpoint);
		const label = `${host}:${port}`;
		const observation = live.find(
			row =>
				row.scope === "Client to listener" &&
				row.target === authority &&
				row.resource === entry.name &&
				(row.resourceKind === target.kind || (!entry.authorities && row.resourceKind === undefined)),
		);
		const addresses =
			observation?.addresses.map(address => ({
				address: address.address,
				...describeAddress(address, target.protocol),
			})) ?? [];
		const targetGaps =
			batch?.gaps.filter(gap => gap.startsWith(`${target.kind}/${target.name} · ${target.endpoint} `)) ?? [];
		const pending = batch?.remaining.some(item => identity(item) === identity(target));
		const state = pending
			? "Pending"
			: addresses.length
				? "Observed"
				: observation || targetGaps.length
					? "Unresolved"
					: "Not checked";
		const reasons = [
			...new Set([...addresses.map(address => address.reason), ...targetGaps, ...(observation?.gaps ?? [])]),
		];
		const verdict: Verdict = addresses.some(address => address.verdict === "no")
			? "no"
			: observation &&
					observation.resolved > 0 &&
					observation.resolved === addresses.length &&
					!observation.gaps.length &&
					addresses.every(address => address.verdict === "yes")
				? "yes"
				: "unverified";
		if (!reasons.length) {
			reasons.push(
				pending
					? "Awaiting a completed probe"
					: batch?.kind && batch.kind !== target.kind
						? "Outside the requested listener type"
						: batch?.publicOnly && !target.publicVip
							? "Outside the requested public listener scope"
							: "No live observation",
			);
		}
		return { label, verdict, reasons, addresses, state, observation, protocol: target.protocol };
	});
	const gaps = entry.gaps ?? (entry.gap ? [entry.gap] : []);
	const verdict: Verdict =
		entry.tls13 === "excluded" || authorities.some(row => row.verdict === "no")
			? "no"
			: authorities.length > 0 && !gaps.length && authorities.every(row => row.verdict === "yes")
				? "yes"
				: "unverified";
	const reasons = [...gaps];
	if (entry.tls13 === "excluded" && entry.listener !== "http") reasons.push("Configured policy excludes TLS 1.3.");
	return { verdict, authorities, reasons };
}
