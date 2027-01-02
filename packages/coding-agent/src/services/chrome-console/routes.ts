import { billingUsageFeature } from "./billing-usage-survey";
import { isHttpMonitorHealthReadPath } from "./http-monitor-health-survey";

// The browser and the proxy share this initial Console route policy.
export const HOME = "/web/home";
export const AUDIT_LOGS = "/web/workspaces/audit-logs-and-alerts/notifications/audit_logs";
export const surveyFilterValue = "xcsh-catalog-survey";
export const surveyFilter = encodeURIComponent(
	JSON.stringify([{ values: [surveyFilterValue], key: "req_id", operator: "In" }]),
)
	.replaceAll("%3A", ":")
	.replaceAll("%2C", ",");
export const SESSION_COOKIE = "xcsh_console";
export const ACCESS_LOG_REPORT =
	"/web/workspaces/distributed-apps/namespaces/default/mesh/service_mesh/default/request";
export const ACCESS_LOG_NAMESPACE = "default";
export function httpLoadBalancerListNamespace(path: string): string | undefined {
	return /^\/web\/workspaces\/distributed-apps\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/load_balancers\/http$/.exec(
		path,
	)?.[1];
}
export function httpLoadBalancerBootstrapPaths(prefix: string, namespace: string) {
	const base = `${prefix}/api/data/namespaces/${namespace}`;
	return { securityEvents: `${base}/app_security/events/aggregation`, serviceGraph: `${base}/graph/service` };
}
const tenantPattern = /^\/managed_tenant\/[a-z0-9][a-z0-9-]{0,62}$/;
const webPath = /^\/web(?:\/[\w.~-]+)*\/?$/;
const apiPath = /^\/api(?:\/[\w.~-]+)+\/?$/;
const apiMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

export type ConsoleMode = "interactive" | "preview" | "survey";

export function siteMapNamespace(path: string): string | undefined {
	return /^\/web\/workspaces\/distributed-apps\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/sites\/site_map$/.exec(
		path,
	)?.[1];
}

export function siteMapGraphPaths(prefix: string, namespace: string): readonly [string, string] {
	const base = `${prefix}/api/data/namespaces/${namespace}/graph`;
	return [`${base}/site`, `${base}/service`];
}

export function accessLogQueryPaths(prefix: string): readonly [string, string] {
	const query = `${prefix}/api/data/namespaces/${ACCESS_LOG_NAMESPACE}/access_logs`;
	return [query, `${query}/aggregation`];
}

export interface ConsoleRequest {
	path: string;
	query: string;
	kind: "page" | "asset" | "api";
	jsonBody?: "required" | "optional";
	previewOperation?: string;
}

export function consoleRequest(
	method: string,
	target: string,
	prefix: string,
	acceptsHtml: boolean,
): ConsoleRequest | undefined {
	if (prefix && !tenantPattern.test(prefix)) return undefined;
	if (!/^\/[!-~]*$/.test(target) || /[#\\]/.test(target)) return undefined;
	const queryStart = target.indexOf("?");
	const path = queryStart < 0 ? target : target.slice(0, queryStart);
	const query = queryStart < 0 ? "" : target.slice(queryStart);
	const matrixStart = path.indexOf(";");
	const canonical = matrixStart < 0 ? path : path.slice(0, matrixStart);
	const billingPath =
		(method === "GET" || method === "HEAD") &&
		canonical.startsWith(`${prefix}/`) &&
		billingUsageFeature(canonical.slice(prefix.length)) !== undefined;
	if (
		!billingPath &&
		(canonical.includes("%") || canonical.includes("//") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(canonical))
	)
		return undefined;
	if (matrixStart >= 0 && (!acceptsHtml || path.slice(matrixStart).includes("/"))) return undefined;

	const scoped = canonical.startsWith(`${prefix}/`) ? canonical.slice(prefix.length) : undefined;
	const safeMethod = method === "GET" || method === "HEAD";
	if (scoped && safeMethod && (webPath.test(scoped) || billingPath)) return { path: canonical, query, kind: "page" };
	if (matrixStart >= 0) return undefined;
	if (safeMethod && /^(?:\/cdn\/[\w./-]+|\/favicon\.ico)$/.test(canonical)) {
		return { path: canonical, query, kind: "asset" };
	}
	if (scoped && apiMethods.has(method) && apiPath.test(scoped) && !/\/managed_tenant\//i.test(scoped)) {
		return { path: canonical, query, kind: "api" };
	}
	return undefined;
}

const viewOverlay =
	/^\(overlay:object-editor;mode=view;name=[\w.~-]+;namespace=[\w.~-]+;objectType=(?:http_loadbalancer;initialActiveTab=Visualization|[\w.~-]+(?:;initialActiveTab=(?:Form|JSON))?)\)$/;
const writeFlow = /(?:^|\/)(?:add|create|edit|new|delete|remove|clone|duplicate|import)(?:\/|$)/i;

const alertsTab =
	/^(\/web\/workspaces\/(?:[\w.-]+(?:\/namespaces\/[\w.-]+)?\/notifications\/alerts|distributed-apps\/namespaces\/default\/mesh\/service_mesh\/default\/alerts|(?:distributed-apps\/namespaces\/[a-z][a-z0-9-]{0,62}\/load_balancers|multi-cloud-app-connect\/namespaces\/[a-z][a-z0-9-]{0,62}\/overview\/applications|web-app-and-api-protection\/namespaces\/[a-z][a-z0-9-]{0,62}\/overview\/security)\/http\/ves-io-http-loadbalancer-[\w.-]+\/security_monitoring\/alerts));scope=(?:all|active)$/;

const httpDdosDisplayState =
	/^(\/web\/workspaces\/(?:distributed-apps\/namespaces\/[a-z][a-z0-9-]{0,62}\/load_balancers\/http|multi-cloud-app-connect\/namespaces\/[a-z][a-z0-9-]{0,62}\/overview\/applications\/http|web-app-and-api-protection\/namespaces\/[a-z][a-z0-9-]{0,62}\/overview\/security\/http)\/ves-io-http-loadbalancer-[\w.-]+\/security_monitoring\/ddos)(?:;view=(?:auto_mitigations|detections)|;data_view=(?:MAP|CHART))$/;
const billingCatalogSelection = /^\/web\/workspaces\/billing\/catalog\/workspaces;id=[a-z]+(?:-[a-z]+)*$/;
const deviceIntelligenceTraffic =
	/^\/web\/workspaces\/bot-defense\/namespaces\/[a-z][a-z0-9-]{0,62}\/overview\/device-intelligence;trafficTypeFilter=%5B%22Human%22%5D$/;

export function withoutSurveyViewState(path: string): string {
	return path
		.replace(/;initialActiveTab=(?:Form|JSON)\)$/, ")")
		.replace(/(;objectType=http_loadbalancer);initialActiveTab=Visualization\)$/, "$1)")
		.replace(alertsTab, "$1")
		.replace(httpDdosDisplayState, "$1");
}

export function surveyConsoleRequest(
	method: string,
	target: string,
	prefix: string,
	acceptsHtml: boolean,
): ConsoleRequest | undefined {
	if (method !== "GET" && method !== "HEAD") return undefined;
	const queryIndex = target.indexOf("?");
	const path = queryIndex < 0 ? target : target.slice(0, queryIndex);
	const query = queryIndex < 0 ? "" : target.slice(queryIndex);
	const scoped = path.slice(prefix.length);
	if (/(?:^|\/)managed_tenant(?:\/|$)/i.test(scoped)) return undefined;
	const overlayIndex = path.indexOf("(");
	const matrixIndex = path.indexOf(";");
	if (
		overlayIndex < 0 &&
		matrixIndex >= 0 &&
		!alertsTab.test(scoped) &&
		!httpDdosDisplayState.test(scoped) &&
		!billingCatalogSelection.test(scoped) &&
		!deviceIntelligenceTraffic.test(scoped) &&
		!/^(?:;dateTime=\d+(?:,\d+)?|;logsFilter=[\w%.,:~-]+|;events=securityEvents)+$/.test(path.slice(matrixIndex))
	)
		return undefined;
	let request = consoleRequest(method, target, prefix, acceptsHtml);
	if (overlayIndex >= 0) {
		if (!acceptsHtml || !viewOverlay.test(path.slice(overlayIndex))) return undefined;
		request = consoleRequest(method, path.slice(0, overlayIndex) + query, prefix, true);
		if (request?.kind !== "page") return undefined;
	}
	if (request?.kind === "page" && writeFlow.test(request.path.slice(prefix.length))) return undefined;
	return request;
}

// Read operations documented in the XC virtual, observability, telemetry_and_insights,
// and tenant_and_identity OpenAPI specs.
export const waapPostReads = [
	["config/application_inventory", "Application inventory"],
	["data/app_firewall/metrics", "App Firewall metrics"],
	["data/app_security/events/aggregation", "Security event aggregation"],
	["data/app_security/incidents/aggregation", "Security incident aggregation"],
	["ml/data/api_endpoints/stats", "API endpoint stats"],
] as const;

const previewPostReads = new Map<string, string>([
	...waapPostReads,
	["data/audit_logs", "Audit Log Query"],
	["data/audit_logs/aggregation", "Audit Log Aggregation"],
	["data/graph/service", "Service Graph Query"],
]);
const namespacedAPI = /^\/api\/(config|data|ml\/data)\/namespaces\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\/(.+)$/;
const loadBalancerRead =
	/^\/api\/config\/namespaces\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\/http_loadbalancers(?:\/([\w.~-]+))?$/;

export function consoleRequestForMode(
	method: string,
	target: string,
	prefix: string,
	acceptsHtml: boolean,
	mode: ConsoleMode,
	bootstrapReads = false,
): ConsoleRequest | "method-refused" | undefined {
	if (mode === "interactive") {
		const request = consoleRequest(method, target, prefix, acceptsHtml);
		if (request) return request;
		// Reload verified view drawers through the same scoped Console shell.
		return target.includes("(overlay:") ? surveyConsoleRequest(method, target, prefix, acceptsHtml) : undefined;
	}
	if (method === "GET" || method === "HEAD") {
		const request = surveyConsoleRequest(method, target, prefix, acceptsHtml);
		if (
			mode === "survey" &&
			request?.kind === "api" &&
			isHttpMonitorHealthReadPath(request.path.slice(prefix.length))
		)
			return "method-refused";
		if (mode === "preview" && method === "GET" && request?.kind === "api") {
			const loadBalancer = loadBalancerRead.exec(request.path.slice(prefix.length));
			if (loadBalancer) {
				return {
					...request,
					previewOperation: loadBalancer[1] ? "Load Balancer details" : "Load Balancer inventory",
				};
			}
		}
		return request;
	}
	const request = consoleRequest(method, target, prefix, acceptsHtml);
	if (request?.kind !== "api" || request.query) return "method-refused";
	const path = request.path.slice(prefix.length);
	// EvaluateAPIAccess and pbac.catalog.List read permission and catalogue data.
	if (mode === "preview" || bootstrapReads) {
		if (method === "POST" && path === "/api/web/namespaces/system/evaluate-api-access") {
			return { ...request, jsonBody: "optional", previewOperation: "API permission check" };
		}
		if (method === "PUT" && path === "/api/web/namespaces/system/catalogs") {
			return { ...request, jsonBody: "optional", previewOperation: "Console catalog" };
		}
	}
	if (mode === "preview" && method === "POST") {
		if (path === "/api/config/namespaces/system/validate_rules") {
			// ValidateRules evaluates the submitted value without persisting configuration.
			return { ...request, jsonBody: "required", previewOperation: "Draft rule validation" };
		}
		const match = namespacedAPI.exec(path);
		const operation = match && previewPostReads.get(`${match[1]}/${match[2]}`);
		if (operation) return { ...request, jsonBody: "required", previewOperation: operation };
	}
	return "method-refused";
}

export function consolePageLink(url: string, origin: string, prefix: string, mode: ConsoleMode): URL | undefined {
	if (!URL.canParse(url)) return undefined;
	const parsed = new URL(url);
	if (parsed.origin !== origin || parsed.username || parsed.password) return undefined;
	const request = consoleRequestForMode("GET", parsed.pathname + parsed.search, prefix, true, mode);
	return request && request !== "method-refused" && request.kind === "page" ? parsed : undefined;
}
