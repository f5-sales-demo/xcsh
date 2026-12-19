export const WHOAMI_PATH = "/api/web/custom/namespaces/system/whoami";
export const LEGACY_WHOAMI_PATH = "/api/web/custom/namespaces/{namespace}/whoami";
export const WHOAMI_NAMESPACE_GUIDANCE = `WhoAmI requires the system namespace. Use GET ${WHOAMI_PATH}.`;

export function resolveWhoamiPath(path: string, namespace: string | undefined): string {
	const match = path.match(/^\/api\/web\/custom\/namespaces\/([^/]+)\/whoami\/?(\?.*)?$/);
	if (!match) return path;
	if ((match[1] !== "{namespace}" && match[1] !== "system") || (namespace !== undefined && namespace !== "system"))
		throw new Error(WHOAMI_NAMESPACE_GUIDANCE);
	return `${WHOAMI_PATH}${match[2] ?? ""}`;
}

export type XcshTelemetryKind =
	| "events"
	| "incidents"
	| "access"
	| "audit"
	| "suspicious"
	| "alerts"
	| "aggregation"
	| "metrics"
	| "dns";

const POST_TELEMETRY: ReadonlyMap<string, XcshTelemetryKind> = new Map([
	["app_security/events", "events"],
	["app_security/events/aggregation", "aggregation"],
	["app_security/events/scroll", "events"],
	["app_security/all_ns_events", "events"],
	["app_security/all_ns_events/aggregation", "aggregation"],
	["app_security/incidents", "incidents"],
	["app_security/incidents/aggregation", "aggregation"],
	["app_security/incidents/scroll", "incidents"],
	["app_security/suspicious_user_logs", "suspicious"],
	["app_security/suspicious_user_logs/aggregation", "aggregation"],
	["app_security/suspicious_user_logs/scroll", "suspicious"],
	["app_security/metrics", "metrics"],
	["l7_ddos/incidents", "incidents"],
	["access_logs", "access"],
	["access_logs/aggregation", "aggregation"],
	["access_logs/scroll", "access"],
	["audit_logs", "audit"],
	["audit_logs/aggregation", "aggregation"],
	["audit_logs/scroll", "audit"],
	["alerts/history/aggregation", "aggregation"],
	["alerts/history/scroll", "alerts"],
]);

const GET_TELEMETRY: ReadonlyMap<string, XcshTelemetryKind> = new Map([
	["app_security/events/scroll", "events"],
	["app_security/incidents/scroll", "incidents"],
	["app_security/suspicious_user_logs/scroll", "suspicious"],
	["access_logs/scroll", "access"],
	["alerts/history", "alerts"],
	["alerts/history/scroll", "alerts"],
	["dns_load_balancers/health_status", "dns"],
]);

/** Match documented methods and operation paths, including saved cards with query strings. */
export function xcshTelemetryKind(method: string, path: string): XcshTelemetryKind | undefined {
	const route = /^\/api\/data\/namespaces\/[^/]+\/(.+)$/.exec(xcshPathname(path))?.[1];
	if (route === undefined) return;
	if (method === "POST") return POST_TELEMETRY.get(route);
	if (method === "GET") return GET_TELEMETRY.get(route);
}

export function xcshDisplayPath(path: string): string {
	return (path.split(/[?#]/, 1)[0] ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "");
}

export function xcshPathname(path: string): string {
	return xcshDisplayPath(path).replace(/\/+$/, "");
}

/** Match reserved Assistant routes after the same URL normalization used for API requests. */
export function isXcshAssistantQueryPath(path: string, base = "https://xcsh.invalid"): boolean {
	const pathname = URL.parse(`${base}${path}`)?.pathname;
	if (!pathname) return false;
	// Decode ASCII escapes without depending on the validity of a namespace's UTF-8.
	const decoded = pathname.replace(/%([0-7][\da-f])/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
	return /^\/api\/gen-ai\/namespaces\/[^/]+\/(?:eval_)?query(?:_feedback)?\/?$/i.test(decoded.replace(/[/\\]+/g, "/"));
}
