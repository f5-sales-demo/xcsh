import { isDeepStrictEqual } from "node:util";
import { API_SPEC_DATA } from "../internal-urls/api-spec-index.generated";
import { resolveSchemaRef } from "../internal-urls/api-spec-resolve";
import type { OpenAPISpec } from "../internal-urls/api-spec-types";
import { apiFields, safeApiText, sensitiveField } from "../tools/xcsh-api-presentation";
import type { InventoryField } from "./http-load-balancer-fields";
import { nonDefaultInventoryValue } from "./inventory-resource-document";

export const ORIGIN_POOL_COLLECTION_PATH = "/api/config/namespaces/{namespace}/origin_pools";
export const TCP_LOAD_BALANCER_COLLECTION_PATH = "/api/config/namespaces/{namespace}/tcp_loadbalancers";

export type LoadBalancerKind = "http" | "tcp";
export type OriginPoolRelationship =
	| { kind: "forward"; loadBalancer: LoadBalancerKind; name: string }
	| { kind: "reverse"; loadBalancer: LoadBalancerKind | "all" };

export const originPoolColumns = [
	{ id: "name", label: "Name" },
	{ id: "originServers", label: "Origin Servers" },
	{ id: "port", label: "Port" },
	{ id: "tls", label: "TLS" },
	{ id: "description", label: "Description" },
] satisfies InventoryField[];

export const originPoolRelationshipColumns = {
	http: { id: "httpLoadBalancers", label: "HTTP Load Balancers" },
	tcp: { id: "tcpLoadBalancers", label: "TCP Load Balancers" },
};

export function originPoolSettings(spec: Record<string, unknown> | undefined) {
	const port = spec?.port;
	const configuredPort =
		typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
	const endpointPort = apiFields(spec?.same_as_endpoint_port) !== undefined;
	const tls = apiFields(spec?.use_tls) !== undefined;
	const noTls = apiFields(spec?.no_tls) !== undefined;
	const servers = spec?.origin_servers;
	return {
		originServers: Array.isArray(servers) && servers.every(server => apiFields(server)) ? servers.length : undefined,
		port: configuredPort ?? (endpointPort ? "Endpoint port" : undefined),
		tls: tls === noTls ? undefined : tls,
	};
}

const advanced = "spec.advanced_options.";
const circuitBreaker = advanced + "circuit_breaker.";
const outlierDetection = advanced + "outlier_detection.";
const tls = "spec.use_tls.";
const customTls = tls + "tls_config.custom_security.";
const subsets = advanced + "enable_subsets";
const mtls = tls + "use_mtls";

type Scalar = string | number | boolean;

// The Origin Pool API documents defaults for timeouts, ejection settings and
// enums. For the remaining settings, the absence of a custom choice uses the
// API default.
const fields: readonly (readonly [id: string, label: string, defaults?: readonly Scalar[]])[] = [
	[circuitBreaker + "connection_limit", "Connection Limit"],
	[circuitBreaker + "max_requests", "Maximum Request Count"],
	[circuitBreaker + "pending_requests", "Pending Requests"],
	[circuitBreaker + "priority", "Priority", ["DEFAULT"]],
	[circuitBreaker + "retries", "Retry Count"],
	[advanced + "connection_timeout", "Connection Timeout", [0, 2000]],
	[subsets, "Origin Server Subsets"],
	[advanced + "http2_options.enabled", "HTTP2 Enabled", [false]],
	[advanced + "http_idle_timeout", "HTTP Idle Timeout", [0, 300000]],
	[advanced + "max_requests_per_connection", "Maximum Requests Per Connection"],
	[outlierDetection + "base_ejection_time", "Base Ejection Time", [30000]],
	[outlierDetection + "consecutive_5xx", "Consecutive 5xx Count", [5]],
	[outlierDetection + "consecutive_gateway_failure", "Consecutive Gateway Failure", [5]],
	[outlierDetection + "interval", "Interval", [10000]],
	[outlierDetection + "max_ejection_percent", "Max Ejection Percentage", [10]],
	[advanced + "panic_threshold", "Panic Threshold"],
	["spec.health_check_port", "Health Check Port"],
	[tls + "max_session_keys", "Max Session Keys Cached"],
	[tls + "sni", "SNI Value"],
	[customTls + "cipher_suites", "Cipher Suites"],
	[customTls + "max_version", "Maximum TLS Version", ["TLS_AUTO"]],
	[customTls + "min_version", "Minimum TLS Version", ["TLS_AUTO"]],
	[mtls, "MTLS Client Certificate"],
	["spec.loadbalancer_algorithm", "Load Balancer Algorithm", ["ROUND_ROBIN"]],
];

export const originPoolOverrideFields: ReadonlyMap<string, InventoryField & { defaults?: readonly Scalar[] }> = new Map(
	fields.map(([id, label, defaults]) => [id, { id, label, defaults }]),
);

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!item.trim()) : [];
}

function subsetSelection(value: unknown): string {
	const selection = apiFields(value);
	if (!selection) return "";
	const classes = Array.isArray(selection.endpoint_subsets) ? selection.endpoint_subsets : [];
	const keys = new Set(classes.flatMap(group => strings(apiFields(group)?.keys)));
	return keys.size ? [...keys].join(", ") : "Enabled";
}

function clientCertificate(configuration: unknown): string {
	const tlsOptions = apiFields(configuration);
	const reference = apiFields(tlsOptions?.use_mtls_obj);
	if (typeof reference?.name === "string" && reference.name.trim()) {
		return typeof reference.namespace === "string" && reference.namespace
			? `${reference.namespace}/${reference.name}`
			: reference.name;
	}
	const inline = apiFields(tlsOptions?.use_mtls)?.tls_certificates;
	const count = Array.isArray(inline)
		? inline.filter(item => {
				const certificate = apiFields(item)?.certificate_url;
				return typeof certificate === "string" && !!certificate.trim();
			}).length
		: 0;
	return count ? count + (count === 1 ? " inline certificate" : " inline certificates") : "";
}

export function originPoolOverrideValue(spec: Record<string, unknown>, id: string): Scalar {
	const value = id
		.split(".")
		.slice(1)
		.reduce<unknown>((parent, key) => apiFields(parent)?.[key], spec);
	if (id === subsets) return subsetSelection(value);
	if (id === mtls) return clientCertificate(spec.use_tls);
	if (Array.isArray(value)) return strings(value).join(", ");
	if (typeof value !== "string" && typeof value !== "boolean" && typeof value !== "number") return "";
	return nonDefaultInventoryValue(value, originPoolOverrideFields.get(id)?.defaults);
}

const apiSpec = API_SPEC_DATA.virtual as OpenAPISpec;
const originPoolSpec = apiFields(apiSpec.components?.schemas?.viewsorigin_poolGetSpecType);
const originPoolMetadata = apiFields(apiSpec.components?.schemas?.schemaObjectGetMetaType);

// The API serializes these defaults even where the OpenAPI property lacks a default annotation.
const additionalDefaults = new Map<string, unknown>([
	["spec.origin_servers[].public_name.refresh_interval", 0],
	["spec.origin_servers[].private_name.refresh_interval", 0],
	[advanced + "disable_proxy_protocol", {}],
	[advanced + "disable_lb_source_ip_persistence", {}],
	[tls + "tls_config.default_security", {}],
	["metadata.disable", false],
]);

// Selecting one of these alternatives changes behavior even with all of its settings at their defaults.
const explicitChoices = new Set([
	"spec.use_tls",
	advanced + "circuit_breaker",
	advanced + "enable_subsets",
	advanced + "http1_config",
	advanced + "http2_options",
	advanced + "outlier_detection",
	tls + "tls_config.custom_security",
	tls + "use_mtls",
	tls + "use_server_verification",
]);

export function originPoolConfiguration(
	spec: Record<string, unknown>,
	metadata: Record<string, unknown>,
	secrets: readonly string[],
): Record<string, unknown> {
	const clean = (value: string) => {
		let text = value;
		for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[Redacted]");
		return safeApiText(text);
	};
	const project = (value: unknown, descriptor: Record<string, unknown> | undefined, path: string): unknown => {
		if (!descriptor || value == null) return undefined;
		const schema = resolveSchemaRef(descriptor, apiSpec);
		if (schema.readOnly === true || schema.writeOnly === true || schema.format === "password") return undefined;
		if (
			isDeepStrictEqual(value, schema.default) ||
			isDeepStrictEqual(value, additionalDefaults.get(path)) ||
			originPoolOverrideFields.get(path)?.defaults?.some(candidate => candidate === value)
		)
			return undefined;
		if (Array.isArray(value)) {
			const items = apiFields(schema.items);
			const projected = value.map(item => project(item, items, path + "[]")).filter(item => item !== undefined);
			return projected.length ? projected : undefined;
		}
		const object = apiFields(value);
		if (object) {
			const properties = apiFields(schema.properties) ?? {};
			const additional = apiFields(schema.additionalProperties);
			const entries = Object.entries(object).flatMap(([key, child]) => {
				if (
					(sensitiveField(key) && key !== "header_transformation_type") ||
					key === "certificate_url" ||
					key === "trusted_ca_url"
				)
					return [];
				const knownProperty = Object.hasOwn(properties, key);
				const childSchema = knownProperty ? apiFields(properties[key]) : additional;
				const projected =
					!knownProperty && additional?.type === "string" && child === ""
						? ""
						: project(child, childSchema, path + "." + key);
				return projected === undefined ? [] : [[clean(key), projected] as const];
			});
			if (entries.length) return Object.fromEntries(entries);
			if (explicitChoices.has(path) || schema["x-displayname"] === "Empty") return {};
			return undefined;
		}
		if (typeof value === "string") return clean(value) || undefined;
		if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value;
		return undefined;
	};
	const configuredMetadata = apiFields(project(metadata, originPoolMetadata, "metadata"));
	const configuredSpec = apiFields(project(spec, originPoolSpec, "spec"));
	return {
		...(configuredMetadata && { metadata: configuredMetadata }),
		...(configuredSpec && { spec: configuredSpec }),
	};
}
