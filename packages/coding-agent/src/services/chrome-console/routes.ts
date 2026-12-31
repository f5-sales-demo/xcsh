// The browser and the proxy share this initial Console route policy.
export const HOME = "/web/home";
export const AUDIT_LOGS = "/web/workspaces/audit-logs-and-alerts/notifications/audit_logs";
export const SESSION_COOKIE = "xcsh_console";
const tenantPattern = /^\/managed_tenant\/[a-z0-9][a-z0-9-]{0,62}$/;
const webPath = /^\/web(?:\/[\w.~-]+)*\/?$/;
const apiPath = /^\/api(?:\/[\w.~-]+)+\/?$/;
const apiMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

export type ConsoleMode = "interactive" | "preview" | "survey";

export interface ConsoleRequest {
	path: string;
	query: string;
	kind: "page" | "asset" | "api";
	jsonBody?: "required" | "optional";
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
	if (canonical.includes("%") || canonical.includes("//") || /(?:^|\/)\.{1,2}(?:\/|$)/.test(canonical))
		return undefined;
	if (matrixStart >= 0 && (!acceptsHtml || path.slice(matrixStart).includes("/"))) return undefined;

	const scoped = canonical.startsWith(`${prefix}/`) ? canonical.slice(prefix.length) : undefined;
	const safeMethod = method === "GET" || method === "HEAD";
	if (scoped && safeMethod && webPath.test(scoped)) return { path: canonical, query, kind: "page" };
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
	/^(\/web\/workspaces\/[\w.-]+(?:\/namespaces\/[\w.-]+)?\/notifications\/alerts);scope=(?:all|active)$/;

export function withoutSurveyViewState(path: string): string {
	return path
		.replace(/;initialActiveTab=(?:Form|JSON)\)$/, ")")
		.replace(/(;objectType=http_loadbalancer);initialActiveTab=Visualization\)$/, "$1)")
		.replace(alertsTab, "$1");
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

// POST operations documented in the XC virtual and tenant_and_identity OpenAPI specs.
const waapReadRoutes: Readonly<Record<string, readonly string[]>> = {
	// Application Objects Inventory
	config: ["application_inventory"],
	// Metrics, Security Events Aggregation Query, Security Incidents Aggregation Query
	data: ["app_firewall/metrics", "app_security/events/aggregation", "app_security/incidents/aggregation"],
	// GET API Endpoints Stats for Namespace
	"ml/data": ["api_endpoints/stats"],
};
const waapReadPath = /^\/api\/(config|data|ml\/data)\/namespaces\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\/(.+)$/;

export function consoleRequestForMode(
	method: string,
	target: string,
	prefix: string,
	acceptsHtml: boolean,
	mode: ConsoleMode,
	bootstrapReads = false,
): ConsoleRequest | "method-refused" | undefined {
	if (mode === "interactive") return consoleRequest(method, target, prefix, acceptsHtml);
	if (method === "GET" || method === "HEAD") return surveyConsoleRequest(method, target, prefix, acceptsHtml);

	// EvaluateAPIAccess and pbac.catalog.List read permission and catalogue data.
	const bootstrap =
		(mode === "preview" || bootstrapReads) &&
		((method === "POST" && target === prefix + "/api/web/namespaces/system/evaluate-api-access") ||
			(method === "PUT" && target === prefix + "/api/web/namespaces/system/catalogs"));
	const request = consoleRequest(method, target, prefix, acceptsHtml);
	if (bootstrap && request?.kind === "api") return { ...request, jsonBody: "optional" };
	if (mode === "preview" && method === "POST" && request?.kind === "api" && !request.query) {
		const match = waapReadPath.exec(request.path.slice(prefix.length));
		if (match && waapReadRoutes[match[1]!]!.includes(match[2]!)) return { ...request, jsonBody: "required" };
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
