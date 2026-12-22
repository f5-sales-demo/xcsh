import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { rootCertificates } from "node:tls";
import type { TlsAddressAudit, TlsAuditRequest } from "@f5-sales-demo/pi-natives";
import {
	computeResourceDiff,
	type ResourceClient,
	type ResourceDiff,
	toManifest,
	validateManifest,
} from "@f5-sales-demo/pi-resource-management";
import { kindResolver, specificationReceipt } from "@f5-sales-demo/xcsh-f5-core";
import { API_CATALOG_DATA } from "../internal-urls/api-catalog-index.generated";
import type { ListenerCapture, ListenerRevision, ReusedListenerEvidence } from "./tls-audit-evidence";
import type { InventoryAudit, InventoryProbeBatch } from "./tls-audit-inventory";
import type { TlsReadiness } from "./tls-audit-readiness";
import type { TlsEvidenceMode } from "./tls-audit-target";
import type { XcshRequestScope } from "./xcsh-request-scope";

type ObjectData = Record<string, unknown>;
type Evidence = { path: string; value: string };
interface ListenerPolicyEvidence extends Evidence {
	selection: "configured" | "inherited" | "unresolved";
	definition?: string;
	reference: string;
}
type Scope = "Client to listener" | "XC configuration" | "Direct origin" | "XC to origin";
type Severity = "high" | "medium" | "info";
export type TlsFinding = { id: string; severity: Severity; scope: Scope; evidence: string; guidance: string };
type Coverage = "observed" | "partial" | "unavailable" | "unverified";
interface ScopedListenerProbe {
	protocol: "https" | "tcp";
	authorize: (address: LookupAddress) => { expiresAt?: number } | undefined;
}
export type Endpoint = { host: string; authority: string; port: number };

export interface LiveAudit {
	scope: "Client to listener" | "Direct origin";
	target: string;
	resource?: string;
	resourceKind?: "http_loadbalancer" | "tcp_loadbalancer";
	interrupted?: boolean;
	coverage: Coverage;
	resolved: number;
	httpsCheck?: boolean;
	addresses: TlsAddressAudit[];
	addressGaps?: { address: string; reason: string }[];
	gaps: string[];
}

export interface ConfigurationAudit {
	scope: "XC configuration";
	target: string;
	coverage: Coverage;
	schemaVersion: string;
	listener: Evidence[];
	configurationDomains?: string[];
	configuredEndpoint?: string;
	probeEndpoints?: string[];
	policyEvidence?: ListenerPolicyEvidence;
	listenerRevision?: ListenerRevision;
	route?: AuditRoute;
	pools: { name: string; namespace: string; paths: string[]; evidence: Evidence[]; gap?: string }[];
	gaps: string[];
	remediation?: { diff: ResourceDiff; path: string; guidance: string; reason?: "tls13-cap" | "obsolete-profile" };
}

export interface TlsAuditReport {
	schemaVersion: 1;
	evidenceMode?: TlsEvidenceMode;
	listenerPolicyQuestion?: "tls13" | "hybrid";
	live: LiveAudit[];
	configuration?: ConfigurationAudit;
	inventory?: InventoryAudit;
	inventoryBatch?: InventoryProbeBatch;
	listenerBatch?: { targets: string[]; remaining: string[]; configurationKey: string; path?: string };
	listenerCapture?: ListenerCapture;
	reusedListenerEvidence?: ReusedListenerEvidence;
	readiness?: TlsReadiness;
	remediationVerification?: "verified" | "still failing" | "inconclusive";
	/** Older journals may have a text-only compliance annotation. */
	compliance?: string;
	clientTelemetry?: { scope: "XC client traffic"; coverage: "unavailable"; reason: string };
	configurationScope?: XcshRequestScope;
	configurationRequests?: { path: string; status?: number }[];
	upstreamTelemetry?: {
		scope: "XC to origin";
		coverage: "observed" | "unverified";
		reason: string;
		httpStatus?: number;
		requestId?: string;
		origin?: {
			source: string;
			transport: "tls" | "cleartext";
			protocol?: string;
			group?: string;
			cipher?: string;
			sni?: string;
			clientIdentity?: string;
			resumed?: boolean;
		};
	};
	findings: TlsFinding[];
	clarification?: string;
	checks?: { headers?: boolean; mtls?: boolean };
	references: string[];
}

const profileChoices = ["default_security", "medium_security", "low_security", "custom_security"] as const;
const hybridGroups = new Set(["X25519MLKEM768", "SecP256r1MLKEM768", "SecP384r1MLKEM1024"]);
export const isHybridTlsGroup = (group: string | undefined): boolean => group !== undefined && hybridGroups.has(group);
const maxAddressesPerFamily = 2;
const maxPoolReads = 24;
const maxCertificateReads = 8;
const trustPem = rootCertificates.join("\n");
export const maxTlsAuditTargets = 10;
export const f5TlsReference =
	"https://docs.f5.com/distributed-cloud/reference/tls-reference/#tls-versions-and-cipher-suites";
const listenerApiReference = "xcsh://api-catalog/http-loadbalancers";
const listenerFields = API_CATALOG_DATA["http-loadbalancers"]?.operations.find(
	operation =>
		operation.method === "PUT" && operation.path === "/api/config/namespaces/{namespace}/http_loadbalancers/{name}",
)?.fieldMetadata;

export type ListenerMode = "http" | "https" | "https_auto_cert" | "unknown";
export type Tls13Policy = "permitted" | "excluded" | "unknown";

export function effectiveListenerPolicy(tlsConfig: unknown): { policy?: string; tls13: Tls13Policy } {
	const config = object(tlsConfig);
	const choices = profileChoices.filter(choice => config[choice] != null);
	if (tlsConfig != null && config !== tlsConfig) return { tls13: "unknown" };
	if (choices.length === 0 && Object.keys(config).length === 0)
		return { policy: "High (inherited)", tls13: "permitted" };
	if (choices.length !== 1 || object(config[choices[0]!]) !== config[choices[0]!]) return { tls13: "unknown" };
	switch (choices[0]) {
		case "default_security":
			return { policy: "High", tls13: "permitted" };
		case "medium_security":
			return { policy: "Medium", tls13: "permitted" };
		case "low_security":
			return { policy: "Low", tls13: "permitted" };
		default: {
			const { min_version: min, max_version: max } = object(config.custom_security);
			const valid = (bound: unknown) =>
				bound == null || (typeof bound === "string" && /^TLS(?:_AUTO|v1_[0-3])$/.test(bound));
			let tls13: Tls13Policy = "unknown";
			if (
				valid(min) &&
				valid(max) &&
				!(
					typeof min === "string" &&
					typeof max === "string" &&
					min !== "TLS_AUTO" &&
					max !== "TLS_AUTO" &&
					min > max
				)
			) {
				if (max === "TLSv1_3") tls13 = "permitted";
				else if (typeof max === "string" && /^TLSv1_[0-2]$/.test(max)) tls13 = "excluded";
			}
			const bounds = [min, max].map(bound => (valid(bound) ? String(bound ?? "TLS_AUTO") : "unknown")).join(" to ");
			return { policy: `Custom (${bounds})`, tls13 };
		}
	}
}

function describeListenerPolicy(tlsConfig: unknown, path: string, choice?: string): ListenerPolicyEvidence {
	const effective = effectiveListenerPolicy(tlsConfig);
	const selector = choice ? `${path}.${choice}` : path;
	const base = { path: selector, reference: listenerApiReference };
	if (!listenerFields?.[selector] || !effective.policy)
		return { ...base, selection: "unresolved", value: "Policy selection or API definition unresolved" };
	if (choice === "custom_security") {
		const min = listenerFields[`${selector}.min_version`];
		const max = listenerFields[`${selector}.max_version`];
		return {
			...base,
			selection: effective.tls13 !== "unknown" && min && max ? "configured" : "unresolved",
			value: effective.policy,
			definition: listenerFields[selector]?.description,
		};
	}
	const high = effective.policy.startsWith("High");
	return {
		...base,
		selection: choice ? "configured" : "inherited",
		value: `${choice ? effective.policy : "High"} · TLS 1.${high ? 2 : 0} through TLS 1.3`,
		definition: "F5 TLS Versions and Cipher Suites documentation defines the security level and its protocol bounds.",
		reference: f5TlsReference,
	};
}

function object(value: unknown): ObjectData {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as ObjectData) : {};
}

function array(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function resourceName(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(value) && !value.includes("..");
}

export function isDnsName(host: string): boolean {
	const labels = host.replace(/\.$/, "").split(".");
	return (
		host.length <= 253 &&
		labels.length > 1 &&
		/[a-z]/i.test(labels.at(-1)!) &&
		labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
	);
}

export function parseAuditEndpoint(value: string): Endpoint {
	try {
		const explicit = /^https:\/\//i.test(value);
		const url = new URL(explicit ? value : `https://${value}`);
		const host = url.hostname.replace(/^\[|\]$/g, "");
		if (
			url.protocol !== "https:" ||
			(!explicit &&
				(value.includes("/") || (!isDnsName(host) && !isIP(value.replace(/:\d+$/, "").replace(/^\[|\]$/g, ""))))) ||
			host.includes("*") ||
			/[?#@\u0000-\u0020\\]/.test(value) ||
			url.username ||
			url.password ||
			!host ||
			!Number(url.port || 443)
		) {
			throw new Error();
		}
		return { host, authority: url.host, port: Number(url.port || 443) };
	} catch {
		throw new Error("Enter a concrete DNS name or an HTTPS URL without credentials, query parameters or a fragment.");
	}
}

function selection(
	spec: ObjectData,
	path: string,
	choices: readonly string[],
	evidence: Evidence[],
): string | undefined {
	const selected = choices.filter(choice => spec[choice] != null);
	for (const choice of selected) evidence.push({ path: `${path}.${choice}`, value: "Configured" });
	if (selected.length !== 1) {
		evidence.push({ path, value: selected.length ? "Conflicting values" : "Choice not returned" });
		return;
	}
	return selected[0];
}

function flag(spec: ObjectData, prefix: string, key: string, evidence: Evidence[]): void {
	evidence.push({
		path: `${prefix}.${key}`,
		value: typeof spec[key] === "boolean" ? (spec[key] ? "Enabled" : "Disabled") : "Not returned",
	});
}

function certificateCount(spec: ObjectData, prefix: string, key: string, type: string, evidence: Evidence[]): void {
	if (key in spec)
		evidence.push({ path: `${prefix}.${key}`, value: `${array(spec[key]).length} ${type} certificate(s)` });
}

function profile(spec: ObjectData, path: string, evidence: Evidence[]): string | undefined {
	const choice = selection(spec, path, profileChoices, evidence);
	if (choice === "custom_security") {
		const custom = object(spec.custom_security);
		for (const key of ["min_version", "max_version"]) {
			const value = custom[key];
			if (typeof value === "string" && /^TLS(?:_AUTO|v1_[0-3])$/.test(value))
				evidence.push({ path: `${path}.custom_security.${key}`, value });
		}
		const configured = array(custom.cipher_suites);
		const suites = configured.filter(
			(value): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value),
		);
		evidence.push({
			path: `${path}.custom_security.cipher_suites`,
			value:
				suites.length === configured.length && suites.length ? suites.join(", ") : `${configured.length} entries`,
		});
	}
	return choice;
}

function certificateEvidence(value: unknown): string {
	if (typeof value !== "string" || !value) return "Certificate material not returned";
	const pem =
		value.startsWith("string:///") && value.length <= 175_000
			? Buffer.from(value.slice("string:///".length), "base64").toString("utf8")
			: value;
	const count = pem.match(/-----BEGIN CERTIFICATE-----/g)?.length;
	return count
		? `${count} PEM certificate(s) · ${count - 1} additional chain entries`
		: "Certificate source configured · PEM chain unavailable";
}

function namedReference(
	input: unknown,
	namespace: string,
	tenant: unknown,
): { name: string; namespace: string } | undefined {
	const ref = object(input);
	const ns = ref.namespace || namespace;
	if (!resourceName(ref.name) || !resourceName(ns) || (ref.tenant && ref.tenant !== tenant)) return;
	return { name: ref.name, namespace: ns };
}

type PoolReference = { name: string; namespace: string; paths: string[] };
type ProfileChange = { path: string[]; choice: "low_security" | "medium_security" | "custom_security" };

export type AuditRoute = {
	path: string;
	selection?: "default" | "explicit";
	field?: string;
	pool?: string;
	hostRewrite?: string;
	gap?: string;
};

export function validAuditRoutePath(path: string): boolean {
	return (
		/^\/(?!\/)[/a-zA-Z0-9._~-]{0,255}$/.test(path) &&
		!path.split("/").some(segment => segment === "." || segment === "..")
	);
}

/** Resolve a plain GET when the pinned route fields determine a unique pool. */
export function resolveAuditRoute(spec: ObjectData, namespace: string, path: string, tenant?: unknown): AuditRoute {
	const matches: { field: string; route: ObjectData }[] = [];
	for (const [index, raw] of array(spec.routes).entries()) {
		const entry = object(raw);
		const field = `spec.routes[${index}]`;
		const route = object(entry.simple_route ?? entry.redirect_route ?? entry.direct_response_route);
		const match = object(route.path);
		if (typeof match.path === "string" && path !== match.path) continue;
		if (typeof match.prefix === "string" && !path.startsWith(match.prefix)) continue;
		if (typeof route.http_method === "string" && !["ANY", "GET"].includes(route.http_method)) continue;
		const port = object(route.incoming_port);
		if (
			!entry.simple_route ||
			match.regex != null ||
			Object.keys(match).some(key => !["path", "prefix"].includes(key)) ||
			port.port != null ||
			port.port_ranges != null ||
			array(route.headers).length ||
			array(route.query_params).length
		)
			return { path, gap: `${field} needs route matching evidence beyond a plain GET path.` };
		matches.push({ field, route });
	}
	if (matches.length > 1) return { path, gap: "Multiple routes match the selected path." };
	const selected = matches[0];
	const pools = array(selected ? selected.route.origin_pools : spec.default_route_pools);
	const refs = pools.map(item => namedReference(object(item).pool, namespace, tenant));
	const names = [...new Set(refs.map(ref => ref && `${ref.namespace}/${ref.name}`))];
	const field = selected ? `${selected.field}.simple_route` : "spec.default_route_pools";
	if (names.length !== 1 || !names[0])
		return { path, field, gap: "The selected route does not determine one same-tenant origin pool." };
	return {
		path,
		field,
		pool: names[0],
		selection: selected ? "explicit" : "default",
		hostRewrite: selected && resourceName(selected.route.host_rewrite) ? selected.route.host_rewrite : undefined,
	};
}

function httpsPort(listener: ObjectData, path: string, evidence: Evidence[]): number | undefined {
	const { port, port_ranges: ranges } = listener;
	const valid = (value: unknown): value is number =>
		typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
	if (valid(port)) evidence.push({ path: `${path}.port`, value: String(port) });
	if (typeof ranges === "string" && /^[0-9,\s-]{1,160}$/.test(ranges))
		evidence.push({ path: `${path}.port_ranges`, value: ranges });
	if (port != null && ranges != null) return;
	if (ranges != null) {
		const single = typeof ranges === "string" && /^\d{1,5}$/.test(ranges.trim()) ? Number(ranges) : 0;
		return valid(single) ? single : undefined;
	}
	return port == null ? 443 : valid(port) ? port : undefined;
}

export function auditListenerConfiguration(spec: ObjectData, namespace: string, tenant?: unknown) {
	const evidence: Evidence[] = [];
	const gaps: string[] = [];
	const pools = new Map<string, PoolReference>();
	const addPools = (list: unknown, path: string) => {
		for (const [index, item] of array(list).entries()) {
			const ref = namedReference(object(item).pool, namespace, tenant);
			const field = `${path}[${index}].pool`;
			if (!ref) {
				gaps.push(`${field} has no same-tenant origin pool reference available to inspect.`);
				continue;
			}
			const key = `${ref.namespace}/${ref.name}`;
			const previous = pools.get(key);
			if (previous) previous.paths.push(field);
			else pools.set(key, { ...ref, paths: [field] });
		}
	};
	addPools(spec.default_route_pools, "spec.default_route_pools");
	for (const [index, route] of array(spec.routes).entries())
		addPools(object(object(route).simple_route).origin_pools, `spec.routes[${index}].simple_route.origin_pools`);

	const mode = selection(spec, "spec", ["http", "https", "https_auto_cert"], evidence) as ListenerMode | undefined;
	if (!mode) gaps.push("The HTTP load balancer configuration does not establish a single listener mode.");
	let effectivePolicy: ReturnType<typeof effectiveListenerPolicy> = {
		tls13: mode === "http" ? "excluded" : "unknown",
	};
	let profileChange: ProfileChange | undefined;
	let policyEvidence: ListenerPolicyEvidence | undefined;
	let listenerResolved = false;
	const certificates: PoolReference[] = [];
	let certificateReferencesComplete = true;
	let port: number | undefined;
	if (mode === "https" || mode === "https_auto_cert") {
		const listener = object(spec[mode]);
		const path = `spec.${mode}`;
		port = httpsPort(listener, path, evidence);
		flag(listener, path, "add_hsts", evidence);
		flag(listener, path, "http_redirect", evidence);
		if (listener.coalescing_options)
			selection(
				object(listener.coalescing_options),
				`${path}.coalescing_options`,
				["default_coalescing", "strict_coalescing"],
				evidence,
			);
		const variant =
			mode === "https" ? selection(listener, path, ["tls_cert_params", "tls_parameters"], evidence) : undefined;
		const tls = variant ? object(listener[variant]) : listener;
		const tlsPath = variant ? `${path}.${variant}` : path;
		const choice = profile(object(tls.tls_config), `${tlsPath}.tls_config`, evidence);
		listenerResolved =
			object(spec[mode]) === spec[mode] &&
			(mode === "https_auto_cert" || !!variant) &&
			(!variant || object(listener[variant]) === listener[variant]);
		if (listenerResolved) {
			effectivePolicy = effectiveListenerPolicy(tls.tls_config);
			policyEvidence = describeListenerPolicy(tls.tls_config, `${tlsPath}.tls_config`, choice);
			if (effectivePolicy.policy)
				evidence.push({ path: `${tlsPath}.tls_config.effective_policy`, value: effectivePolicy.policy });
			evidence.push({ path: `${tlsPath}.tls_config.tls13_policy`, value: effectivePolicy.tls13 });
		}
		if (!listenerResolved) gaps.push(`${path} does not establish a single HTTPS certificate configuration.`);
		if (port === undefined) gaps.push(`${path} does not establish a single HTTPS port.`);
		if (port === 443 && listener.port == null && listener.port_ranges == null)
			evidence.push({ path: `${path}.port`, value: "443 (inherited)" });
		if (
			choice === "low_security" ||
			choice === "medium_security" ||
			(choice === "custom_security" && effectivePolicy.tls13 === "excluded")
		)
			profileChange = { path: [...(variant ? [mode, variant] : [mode]), "tls_config"], choice };
		certificateCount(tls, tlsPath, "certificates", "referenced", evidence);
		if (tls.certificates != null && !Array.isArray(tls.certificates)) certificateReferencesComplete = false;
		certificateCount(tls, tlsPath, "tls_certificates", "inline", evidence);
		for (const [index, certificate] of array(tls.tls_certificates).entries()) {
			evidence.push({
				path: `${tlsPath}.tls_certificates[${index}].certificate_url`,
				value: certificateEvidence(object(certificate).certificate_url),
			});
		}
		for (const [index, certificate] of array(tls.certificates).entries()) {
			const path = `${tlsPath}.certificates[${index}]`;
			const ref = namedReference(certificate, namespace, tenant);
			if (ref) certificates.push({ ...ref, paths: [path] });
			else {
				certificateReferencesComplete = false;
				gaps.push(`${path} has no same-tenant certificate reference available to inspect.`);
			}
		}
		if (selection(tls, tlsPath, ["no_mtls", "use_mtls"], evidence) === "use_mtls") {
			const mtls = object(tls.use_mtls);
			flag(mtls, `${tlsPath}.use_mtls`, "client_certificate_optional", evidence);
			selection(mtls, `${tlsPath}.use_mtls`, ["trusted_ca", "trusted_ca_url"], evidence);
			selection(mtls, `${tlsPath}.use_mtls`, ["crl", "no_crl"], evidence);
		}
		if (mode === "https_auto_cert")
			evidence.push({ path, value: "Automatic certificate · inspect the live listener for the served chain" });
	}
	const domains = array(spec.domains);
	const configurationDomains = [
		...new Set(
			domains.flatMap(domain =>
				typeof domain === "string" && isDnsName(domain.replace(/^\*\./, ""))
					? [domain.toLowerCase().replace(/\.$/, "")]
					: [],
			),
		),
	];
	const hostname = configurationDomains[0];
	const configuredEndpoint =
		port &&
		configurationDomains.length === 1 &&
		hostname &&
		!hostname.includes("*") &&
		domains.every(domain => typeof domain === "string" && isDnsName(domain))
			? `https://${hostname}${port === 443 ? "" : `:${port}`}`
			: undefined;
	const publicVip = spec.advertise_on_public_default_vip != null || spec.advertise_on_public != null;
	const probeEndpoints: string[] = [];
	if (mode === "https" || mode === "https_auto_cert") {
		if (domains.some(domain => typeof domain !== "string" || !isDnsName(domain.replace(/^\*\./, ""))))
			gaps.push("The configuration includes a domain entry that does not identify a concrete DNS hostname.");
		for (const domain of configurationDomains.filter(domain => domain.includes("*")))
			gaps.push(`${domain} requires a concrete authorized hostname for live verification.`);
		if (!publicVip) gaps.push("The listener has no configured public VIP. Select a concrete authorized endpoint.");
		if (listenerResolved && port && publicVip)
			probeEndpoints.push(
				...configurationDomains
					.filter(domain => !domain.includes("*"))
					.sort()
					.map(domain => `https://${domain}${port === 443 ? "" : `:${port}`}`),
			);
	}
	return {
		mode: mode ?? ("unknown" as const),
		listenerResolved,
		effectivePolicy,
		evidence,
		gaps,
		pools: [...pools.values()],
		certificates,
		certificateReferencesComplete,
		concreteDomains:
			Array.isArray(spec.domains) && domains.every(domain => typeof domain === "string" && isDnsName(domain)),
		obsoleteProfile: profileChange?.choice === "custom_security" ? undefined : profileChange,
		cappedProfile: profileChange?.choice === "custom_security" ? profileChange : undefined,
		configurationDomains,
		configuredEndpoint,
		policyEvidence,
		probeEndpoints,
	};
}

export function auditOriginConfiguration(spec: ObjectData): Evidence[] {
	const evidence: Evidence[] = [];
	if (selection(spec, "spec", ["no_tls", "use_tls"], evidence) !== "use_tls") return evidence;
	const tls = object(spec.use_tls);
	const path = "spec.use_tls";
	selection(tls, path, ["sni", "disable_sni", "use_host_header_as_sni"], evidence);
	if (typeof tls.sni === "string" && /^[a-zA-Z0-9.-]{1,253}$/.test(tls.sni))
		evidence.push({ path: `${path}.sni`, value: tls.sni });
	const serverVerification = selection(
		tls,
		path,
		["skip_server_verification", "use_server_verification", "volterra_trusted_ca"],
		evidence,
	);
	if (serverVerification === "use_server_verification")
		selection(
			object(tls.use_server_verification),
			`${path}.use_server_verification`,
			["trusted_ca", "trusted_ca_url"],
			evidence,
		);
	const mtls = selection(tls, path, ["no_mtls", "use_mtls", "use_mtls_obj"], evidence);
	if (mtls === "use_mtls")
		certificateCount(object(tls.use_mtls), `${path}.use_mtls`, "tls_certificates", "inline", evidence);
	const caching = selection(
		tls,
		path,
		["default_session_key_caching", "disable_session_key_caching", "max_session_keys"],
		evidence,
	);
	if (caching === "max_session_keys" && Number.isInteger(tls.max_session_keys))
		evidence.push({ path: `${path}.max_session_keys`, value: String(tls.max_session_keys) });
	profile(object(tls.tls_config), `${path}.tls_config`, evidence);
	return evidence;
}

export async function readAuditConfiguration(
	client: ResourceClient,
	namespace: string,
	name: string,
	signal: AbortSignal,
	routePath?: string,
	scope: "full" | "listener" | "policy" = "full",
): Promise<ConfigurationAudit> {
	const report: ConfigurationAudit = {
		scope: "XC configuration",
		target: `${namespace}/${name}`,
		schemaVersion: specificationReceipt.version,
		coverage: "unavailable",
		listener: [],
		pools: [],
		gaps: [],
	};
	const lbKind = kindResolver.resolveKind("http_loadbalancer");
	const lb = await client.get(lbKind, name, namespace);
	signal.throwIfAborted();
	if (!lb.resource) {
		report.gaps.push(`HTTP load balancer read failed (${lb.error?.kind ?? "unavailable"}).`);
		return report;
	}
	const baseline = toManifest(lb.resource, "http_loadbalancer");
	if (baseline.metadata.name !== name || baseline.metadata.namespace !== namespace) {
		report.gaps.push("The response did not confirm the requested load balancer identity.");
		return report;
	}
	const tenant = object(lb.resource.system_metadata).tenant;
	const parsed = auditListenerConfiguration(baseline.spec, namespace, tenant);
	const loadBalancer = auditResourceRevision(lb.resource, name, namespace, tenant);
	report.listener = parsed.evidence;
	report.configurationDomains = parsed.configurationDomains;
	report.configuredEndpoint = parsed.configuredEndpoint;
	report.probeEndpoints = baseline.metadata.disable === true ? [] : parsed.probeEndpoints;
	report.policyEvidence = parsed.policyEvidence;
	if (baseline.metadata.disable === true) report.gaps.push("The load balancer is disabled in configuration.");
	report.gaps.push(...parsed.gaps);
	if (scope === "policy") {
		report.coverage = report.gaps.length ? "partial" : "observed";
		return report;
	}
	if (routePath) report.route = resolveAuditRoute(baseline.spec, namespace, routePath, tenant);
	if (scope === "full" && parsed.pools.length) {
		const poolKind = kindResolver.resolveKind("origin_pool");
		if (parsed.pools.length > maxPoolReads)
			report.gaps.push(`Origin inventory limited to ${maxPoolReads} pool reads.`);
		const candidates = parsed.pools.slice(0, maxPoolReads);
		for (let start = 0; start < candidates.length; start += 4) {
			const batch = await Promise.all(
				candidates.slice(start, start + 4).map(async ref => {
					const pool = await client.get(poolKind, ref.name, ref.namespace);
					if (!pool.resource)
						return {
							...ref,
							evidence: [],
							gap: `Origin pool read failed (${pool.error?.kind ?? "unavailable"}).`,
						};
					return { ...ref, evidence: auditOriginConfiguration(toManifest(pool.resource, "origin_pool").spec) };
				}),
			);
			signal.throwIfAborted();
			report.pools.push(...batch);
		}
	}
	if (parsed.certificates.length > maxCertificateReads)
		report.gaps.push(`Certificate inventory limited to ${maxCertificateReads} resource reads.`);
	const certificateRevisions: ListenerRevision["certificates"] = [];
	let referencesComplete = parsed.certificateReferencesComplete && parsed.certificates.length <= maxCertificateReads;
	if (parsed.certificates.length) {
		const kind = kindResolver.resolveKind("certificate");
		const results = await Promise.all(
			parsed.certificates.slice(0, maxCertificateReads).map(async ref => {
				const result = await client.get(kind, ref.name, ref.namespace);
				return { ref, result };
			}),
		);
		signal.throwIfAborted();
		for (const { ref, result } of results) {
			const path = ref.paths[0]!;
			if (!result.resource) {
				referencesComplete = false;
				report.gaps.push(`${path} · Certificate read failed (${result.error?.kind ?? "unavailable"}).`);
				continue;
			}
			const cert = toManifest(result.resource, "certificate").spec;
			const revision = auditResourceRevision(result.resource, ref.name, ref.namespace, tenant);
			if (revision) certificateRevisions.push({ path, ...revision });
			else referencesComplete = false;
			report.listener.push({
				path,
				value: `${ref.namespace}/${ref.name} · ${certificateEvidence(cert.certificate_url)}`,
			});
			const chain = namedReference(cert.certificate_chain, ref.namespace, tenant);
			if (chain) {
				report.listener.push({
					path: `${path}.spec.certificate_chain`,
					value: `Additional chain configured · ${chain.namespace}/${chain.name}`,
				});
				if (loadBalancer && parsed.concreteDomains && report.probeEndpoints.length) {
					const chainKind = kindResolver.resolveKind("certificate_chain");
					const { resource } = await client.get(chainKind, chain.name, chain.namespace);
					signal.throwIfAborted();
					const chainRevision = resource && auditResourceRevision(resource, chain.name, chain.namespace, tenant);
					if (chainRevision)
						certificateRevisions.push({ path: `${path}.spec.certificate_chain`, ...chainRevision });
					else referencesComplete = false;
				}
			} else if (cert.certificate_chain != null) referencesComplete = false;
		}
	}
	if (loadBalancer && typeof tenant === "string" && parsed.concreteDomains && referencesComplete)
		report.listenerRevision = { tenant, loadBalancer, certificates: certificateRevisions };
	const change = parsed.cappedProfile ?? parsed.obsoleteProfile;
	if (change) {
		const proposal = structuredClone(baseline);
		const current = change.path.reduce((node, key) => object(node[key]), baseline.spec);
		const desired = change.path.reduce((node, key) => object(node[key]), proposal.spec);
		const previous = object(current[change.choice]);
		const capped = change.choice === "custom_security";
		delete desired[change.choice];
		desired.default_security = {};
		const valid = (manifest: typeof baseline) =>
			validateManifest(
				{
					kind: manifest.kind,
					metadata: { name, namespace },
					spec: manifest.spec,
					rawObject: { ...manifest },
				},
				kindResolver,
				namespace,
				{ operation: "update" },
			).result.valid;
		if (
			valid(proposal) &&
			baseline.metadata.name === name &&
			baseline.metadata.namespace === namespace &&
			(capped ? valid(baseline) : Object.keys(previous).length === 0)
		) {
			const path = `spec.${change.path.join(".")}`;
			report.remediation = {
				path,
				diff: computeResourceDiff({ [path]: { [change.choice]: previous } }, { [path]: { default_security: {} } }),
				reason: capped ? "tls13-cap" : "obsolete-profile",
				guidance:
					"Export the latest resource and change only this TLS profile. Use xcsh update --dry-run client to review the diff, then re-read the resource before applying the reviewed update.",
			};
		} else {
			report.gaps.push("The pinned schema or resource identity could not validate a High profile preview.");
		}
	}
	report.coverage = report.gaps.length || report.pools.some(pool => pool.gap) ? "partial" : "observed";
	return report;
}

function auditResourceRevision(resource: ObjectData, name: string, namespace: string, tenant: unknown) {
	const metadata = object(resource.metadata);
	const system = object(resource.system_metadata);
	const version = resource.resource_version ?? system.resource_version;
	if (
		metadata.name === name &&
		metadata.namespace === namespace &&
		typeof tenant === "string" &&
		tenant &&
		system.tenant === tenant &&
		typeof system.uid === "string" &&
		system.uid &&
		typeof version === "string" &&
		version
	)
		return { target: `${namespace}/${name}`, uid: system.uid, version };
}

export function certificateFailed(cert: NonNullable<TlsAddressAudit["certificate"]>): boolean {
	return (
		!cert.trusted || !cert.hostnameMatches || !cert.timeValid || !cert.serverPurpose || cert.validation !== "verified"
	);
}

export function classifyPqc(audit: LiveAudit) {
	const samples = audit.addresses.map(({ address, handshakes }) => {
		const groups = [
			...new Set(
				handshakes.flatMap(row =>
					row.group &&
					hybridGroups.has(row.group) &&
					(row.status === "negotiated" || row.clientCertificate === "required")
						? [row.group]
						: [],
				),
			),
		];
		const rejected = [...hybridGroups].every(group =>
			handshakes.some(row => row.offer === group && row.status === "rejected" && !row.certificateRequested),
		);
		return { address, groups, status: groups.length ? "hybrid" : rejected ? "absent" : "unverified" };
	});
	const hybrid = samples.filter(sample => sample.status === "hybrid").length;
	const absent = samples.filter(sample => sample.status === "absent").length;
	const unverified = Math.max(audit.resolved, samples.length) - hybrid - absent;
	return { hybrid, absent, unverified, groups: [...new Set(samples.flatMap(sample => sample.groups))], samples };
}

export function classifyLive(audit: LiveAudit, headersRequested: boolean): TlsFinding[] {
	const findings: TlsFinding[] = [];
	const add = (id: string, severity: Severity, evidence: string, guidance: string) =>
		findings.push({ id, severity, scope: audit.scope, evidence, guidance });
	for (const target of audit.addresses) {
		const modern = target.handshakes.find(row => row.offer === "Modern");
		const accepted = target.handshakes.filter(row => row.status === "negotiated");
		const legacy = accepted.filter(row => row.protocol && ["TLSv1", "TLSv1.1"].includes(row.protocol));
		if (legacy.length)
			add(
				"TLS_LEGACY_PROTOCOL",
				"high",
				`${target.address} accepted ${[...new Set(legacy.map(row => row.protocol))].join(", ")}.`,
				"Disable TLS 1.0 and 1.1 after checking client requirements.",
			);
		const weak = accepted.filter(row => /(?:3DES|RC4|NULL|EXPORT|DES-CBC|_CBC_)/i.test(row.cipher ?? ""));
		if (weak.length)
			add(
				"TLS_LEGACY_CIPHER",
				"medium",
				`${target.address} accepted ${[...new Set(weak.map(row => row.cipher))].join(", ")}.`,
				"Prefer AEAD suites with forward secrecy.",
			);
		const trust = target.certificate;
		if (trust && certificateFailed(trust)) {
			const missing =
				!trust.trusted &&
				audit.addresses.some(
					other =>
						other.certificate?.trusted &&
						other.certificate.served[0]?.sha256 === trust.served[0]?.sha256 &&
						other.certificate.verified
							.slice(1, -1)
							.some(cert => !trust.served.some(served => served.sha256 === cert.sha256)),
				);
			add(
				missing ? "TLS_CHAIN_INTERMEDIATE_MISSING" : "TLS_CERTIFICATE_VALIDATION",
				"high",
				`${target.address} · ${missing ? "A verified path on another sampled address uses an intermediate this listener did not send." : trust.validation}`,
				"Check the configured leaf, intermediate chain, trust anchors, server purpose, validity and service identity.",
			);
		}
		if (trust && !trust.chainOrdered)
			add(
				"TLS_CHAIN_ORDER",
				"medium",
				`${target.address} served certificates out of issuer order.`,
				"Configure the leaf followed by its issuing intermediates.",
			);
		if (modern?.clientCertificate === "required")
			add(
				"TLS_CLIENT_CERTIFICATE_REQUIRED",
				"info",
				`${target.address} explicitly rejected a connection without a client certificate.`,
				"Use an approved client identity for authenticated acceptance.",
			);
		if (headersRequested && target.headers?.status === "observed" && !target.headers.hsts)
			add(
				"HTTPS_HSTS_ABSENT",
				"medium",
				`${target.address} returned no active HSTS policy on the authenticated HTTPS response.`,
				"Evaluate HSTS for this HTTPS service and its domain policy.",
			);
	}
	return findings;
}

export async function auditEndpoint(
	endpoint: Endpoint,
	scope: LiveAudit["scope"],
	headers: boolean,
	signal: AbortSignal,
	cancellation?: AbortSignal,
	options?: {
		request?: TlsAuditRequest;
		publicHttps?: boolean;
		listener?: ScopedListenerProbe;
	},
): Promise<LiveAudit> {
	const { request, publicHttps, listener } = options ?? {};
	const report: LiveAudit = {
		scope,
		target: endpoint.authority,
		coverage: "unavailable",
		resolved: 0,
		httpsCheck: listener ? listener.protocol === "https" : publicHttps || headers || !!request,
		addresses: [],
		gaps: [],
	};
	let addresses: LookupAddress[];
	const dnsSignal = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
	let rejectLookup: () => void = () => {};
	try {
		addresses = await Promise.race([
			lookup(endpoint.host, { all: true }),
			new Promise<never>((_, reject) => {
				rejectLookup = () => reject(dnsSignal.reason);
				dnsSignal.addEventListener("abort", rejectLookup, { once: true });
				if (dnsSignal.aborted) rejectLookup();
			}),
		]);
	} catch {
		if (!listener) cancellation?.throwIfAborted();
		if (listener && signal.aborted) report.interrupted = true;
		report.gaps.push(
			cancellation?.aborted
				? "Cancelled during DNS resolution."
				: dnsSignal.aborted
					? "DNS resolution timed out."
					: "No usable address was resolved.",
		);
		return report;
	} finally {
		dnsSignal.removeEventListener("abort", rejectLookup);
	}
	const unique = [...new Map(addresses.map(address => [address.address, address])).values()];
	report.resolved = unique.length;
	if (listener) return verifyInventoryAddresses(report, endpoint, unique, listener, signal, cancellation);
	const eligible = publicHttps ? unique.filter(isPublicAuditAddress) : unique;
	const excluded = unique.length - eligible.length;
	if (excluded) report.gaps.push(`Skipped ${excluded} non-public DNS address(es).`);
	const sample =
		request && !publicHttps
			? eligible.slice(0, 1)
			: [4, 6].flatMap(family =>
					eligible.filter(address => address.family === family).slice(0, maxAddressesPerFamily),
				);
	if (sample.length < eligible.length)
		report.gaps.push(`Sampled ${sample.length} of ${eligible.length} eligible resolved addresses.`);
	if (!sample.length) return report;
	const native = await import("@f5-sales-demo/pi-natives").catch(() => undefined);
	const tlsAuditAddress = native?.tlsAuditAddress;
	if (typeof tlsAuditAddress !== "function") {
		report.gaps.push("TLS audit requires the source-matched native addon.");
		return report;
	}
	const results = await Promise.allSettled(
		sample.map(({ address }) =>
			tlsAuditAddress(
				{ address, host: endpoint.host, port: endpoint.port, headers, trustPem, request, verifyHttps: publicHttps },
				AbortSignal.any([signal]),
			),
		),
	);
	cancellation?.throwIfAborted();
	if (signal.aborted) report.gaps.push("Audit deadline reached.");
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") report.addresses.push(result.value);
		else report.gaps.push(`Native TLS probe unavailable for ${sample[index]?.address}.`);
	}
	const observed = report.addresses.some(address =>
		address.handshakes.some(row => row.status === "negotiated" || row.status === "rejected"),
	);
	const partial = report.addresses.some(
		address =>
			address.handshakes.some(row => !["negotiated", "rejected"].includes(row.status)) ||
			((headers || publicHttps) && (address.request ?? address.headers)?.status !== "observed"),
	);
	report.coverage = observed ? (partial || report.gaps.length ? "partial" : "observed") : "unavailable";
	return report;
}

async function verifyInventoryAddresses(
	report: LiveAudit,
	endpoint: Endpoint,
	addresses: LookupAddress[],
	listener: ScopedListenerProbe,
	signal: AbortSignal,
	cancellation?: AbortSignal,
): Promise<LiveAudit> {
	if (!addresses.length) {
		report.gaps.push("No usable address was resolved.");
		return report;
	}
	const native = await import("@f5-sales-demo/pi-natives").catch(() => undefined);
	if (typeof native?.tlsAuditAddress !== "function") {
		report.gaps.push("TLS audit requires the source-matched native addon.");
		return report;
	}
	const addressGaps: NonNullable<LiveAudit["addressGaps"]> = [];
	// Each authority processes its DNS answers in bounded waves.
	for (let start = 0; start < addresses.length && !signal.aborted; start += 2) {
		await Promise.all(
			addresses.slice(start, start + 2).map(async answer => {
				const { address } = answer;
				const approval = listener.authorize(answer);
				const remaining = approval?.expiresAt === undefined ? undefined : approval.expiresAt - Date.now();
				if (!approval || (remaining !== undefined && remaining <= 0)) {
					addressGaps.push({ address, reason: "Excluded from the approved listener address scope" });
					return;
				}
				const deadline =
					remaining === undefined
						? signal
						: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(remaining, 2_147_483_647)))]);
				try {
					const observation = await native.tlsAuditAddress(
						{
							address,
							host: endpoint.host,
							port: endpoint.port,
							headers: false,
							trustPem,
							listenerProtocol: listener.protocol,
						},
						AbortSignal.any([deadline]),
					);
					report.addresses.push(observation);
				} catch {
					addressGaps.push({
						address,
						reason:
							deadline.aborted && !signal.aborted
								? "Approval expired during TLS verification"
								: "TLS verification did not complete",
					});
				}
			}),
		);
	}
	if (signal.aborted) {
		report.interrupted = true;
		report.gaps.push(
			cancellation?.aborted ? "Cancelled during TLS verification." : "TLS verification deadline reached.",
		);
		const completed = new Set([...report.addresses, ...addressGaps].map(row => row.address));
		for (const { address } of addresses)
			if (!completed.has(address)) addressGaps.push({ address, reason: "Verification did not start" });
	}
	const order = new Map(addresses.map(({ address }, index) => [address, index]));
	report.addresses.sort((a, b) => order.get(a.address)! - order.get(b.address)!);
	if (addressGaps.length) {
		report.addressGaps = addressGaps.sort((a, b) => order.get(a.address)! - order.get(b.address)!);
		for (const reason of new Set(addressGaps.map(row => row.reason))) {
			const count = addressGaps.filter(row => row.reason === reason).length;
			report.gaps.push(`${reason} · ${count} address(es).`);
		}
	}
	report.gaps.sort();
	report.coverage = report.addresses.length ? (report.gaps.length ? "partial" : "observed") : "unavailable";
	return report;
}

const nonPublicV4 = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 3],
] as const)
	nonPublicV4.addSubnet(address, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const nonPublicV6 = new BlockList();
for (const [address, prefix] of [
	["2001::", 23],
	["2001:db8::", 32],
	["2002::", 16],
	["3fff::", 20],
] as const)
	nonPublicV6.addSubnet(address, prefix, "ipv6");

export function isPublicAuditAddress({ address, family }: LookupAddress): boolean {
	if (family === 4) return !nonPublicV4.check(address);
	return family === 6 && globalV6.check(address, "ipv6") && !nonPublicV6.check(address, "ipv6");
}
