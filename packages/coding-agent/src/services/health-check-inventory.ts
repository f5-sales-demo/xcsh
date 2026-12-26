import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventoryValueRows, nonDefaultInventoryValue } from "./inventory-resource-document";

export const HEALTH_CHECK_COLLECTION_PATH = "/api/config/namespaces/{namespace}/healthchecks";
export const HEALTH_CHECK_DEFAULT_ROUTE = "route-3131aae42cb83e0fd8e8";
export const ENDPOINT_HEALTH_CHECK_ROUTE = "route-1a415717abda26172d38";

// Each entry pairs a verified collection with its corresponding object view.
export const healthCheckObjectRoutes = new Map([
	["route-fb652c5f5e13499abd26", "route-36ad82529825245407ef"],
	["route-28e1cc917504f09e50e5", "route-6f38000b62a92ef7fe8b"],
	["route-711bace24500c761e70f", ENDPOINT_HEALTH_CHECK_ROUTE],
	["route-3f5ebe63fa24c3220442", "route-5fa76e17de33514c92b9"],
	[HEALTH_CHECK_DEFAULT_ROUTE, "route-9945a0d0f4f9a2b8d08a"],
]);

export const healthCheckColumns = [
	{ id: "probeType", label: "Type" },
	{ id: "probeInterval", label: "Interval" },
	{ id: "probeTimeout", label: "Response Timeout" },
	{ id: "probeJitter", label: "Jitter" },
] as const;

export const healthCheckOptionalColumns = [
	{ id: "probePath", label: "Path" },
	{ id: "probeExpectedStatus", label: "Expected HTTP Status" },
	{ id: "probeHostHeader", label: "Host Header" },
	{ id: "probeHttp2", label: "Use HTTP/2" },
	{ id: "healthyThreshold", label: "Healthy Threshold" },
	{ id: "unhealthyThreshold", label: "Unhealthy Threshold" },
] as const;

export const healthCheckMetadataColumns = [
	{ id: "creatorClass", label: "Creator Class" },
	{ id: "objectIndex", label: "Object Index" },
	{ id: "uid", label: "UID" },
] as const;

const finitePositive = (value: unknown) => typeof value === "number" && value > 0 && Number.isFinite(value);
const seconds = (value: unknown) => (finitePositive(value) ? `${value} s` : undefined);

export function healthCheckSettings(spec: Record<string, unknown>) {
	const jitter =
		typeof spec.jitter_percent === "number" && Number.isFinite(spec.jitter_percent)
			? nonDefaultInventoryValue(spec.jitter_percent, [0])
			: "";
	return {
		probeType: apiFields(spec.http_health_check)
			? "HTTP"
			: apiFields(spec.tcp_health_check)
				? "TCP"
				: apiFields(spec.udp_icmp_health_check)
					? "UDP/ICMP"
					: undefined,
		probeInterval: seconds(spec.interval),
		probeTimeout: seconds(spec.timeout),
		probeJitter: jitter === "" ? undefined : `${jitter}%`,
	};
}

function httpProbeOptions(spec: Record<string, unknown>) {
	const http = apiFields(spec.http_health_check);
	const path = typeof http?.path === "string" ? http.path.split(/[?#]/, 1)[0] : undefined;
	const statuses = Array.isArray(http?.expected_status_codes)
		? http.expected_status_codes.filter(
				(value): value is string => typeof value === "string" && /^[1-5]\d{2}(?:-[1-5]\d{2})?$/.test(value),
			)
		: [];
	return {
		probePath: path?.startsWith("/") && !path.startsWith("//") ? path : undefined,
		probeExpectedStatus: [...new Set(statuses)].join(", ") || undefined,
		probeHostHeader:
			typeof http?.host_header === "string" && /^[a-z0-9.:[\]-]+$/i.test(http.host_header)
				? http.host_header
				: undefined,
		probeHttp2: typeof http?.use_http2 === "boolean" ? http.use_http2 : undefined,
	};
}

export function healthCheckInventoryFields(spec: Record<string, unknown>) {
	return {
		...healthCheckSettings(spec),
		...httpProbeOptions(spec),
		healthyThreshold: finitePositive(spec.healthy_threshold) ? spec.healthy_threshold : undefined,
		unhealthyThreshold: finitePositive(spec.unhealthy_threshold) ? spec.unhealthy_threshold : undefined,
	};
}

export function healthCheckProbeFields(
	spec: Record<string, unknown>,
	text: (value: unknown) => string | undefined,
): InventoryValueRows {
	const http = apiFields(spec.http_health_check);
	const { probePath, probeExpectedStatus } = httpProbeOptions(spec);
	const request = text(probePath);
	const settings = healthCheckSettings(spec);
	return [
		["Probe", http ? (request ? `HTTP GET ${request}` : "HTTP GET") : settings.probeType],
		["Response timeout", settings.probeTimeout],
		["Interval", settings.probeInterval],
		["Expected HTTP status", probeExpectedStatus],
	];
}

export function healthCheckAdditionalProbeFields(
	spec: Record<string, unknown>,
	text: (value: unknown) => string | undefined,
): InventoryValueRows {
	const http = apiFields(spec.http_health_check);
	const tcp = apiFields(spec.tcp_health_check);
	const { probeHostHeader, probeHttp2 } = httpProbeOptions(spec);
	const added = Object.keys(apiFields(http?.headers) ?? {}).length;
	const removed = Array.isArray(http?.request_headers_to_remove) ? http.request_headers_to_remove.length : 0;
	const configured = (value: unknown) => (typeof value === "string" && value.length ? "Configured" : undefined);
	return [
		["Host header", text(probeHostHeader)],
		["HTTP/2", probeHttp2 ? "Enabled" : undefined],
		["Request headers added", added ? String(added) : undefined],
		["Request headers removed", removed ? String(removed) : undefined],
		["Expected response payload", configured(http?.expected_response ?? tcp?.expected_response)],
		["TCP send payload", configured(tcp?.send_payload)],
	];
}

export function healthCheckThresholds(spec: Record<string, unknown>): InventoryValueRows {
	return [
		["Healthy threshold", finitePositive(spec.healthy_threshold) ? String(spec.healthy_threshold) : undefined],
		["Unhealthy threshold", finitePositive(spec.unhealthy_threshold) ? String(spec.unhealthy_threshold) : undefined],
	];
}
