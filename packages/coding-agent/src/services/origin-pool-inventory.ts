import { apiFields } from "../tools/xcsh-api-presentation";
import type { InventoryField } from "./http-load-balancer-fields";

export const ORIGIN_POOL_COLLECTION_PATH = "/api/config/namespaces/{namespace}/origin_pools";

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
	return originPoolOverrideFields.get(id)?.defaults?.includes(value) ? "" : value;
}
