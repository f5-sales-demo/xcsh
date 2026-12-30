// The browser and the proxy share this initial Console route policy.
export const HOME = "/web/home";
export const AUDIT_LOGS = "/web/workspaces/audit-logs-and-alerts/notifications/audit_logs";
export const SESSION_COOKIE = "xcsh_console";
export const ACCESS_LOG_REPORT =
	"/web/workspaces/distributed-apps/namespaces/default/mesh/service_mesh/default/request";
export const ACCESS_LOG_NAMESPACE = "default";
const tenantPattern = /^\/managed_tenant\/[a-z0-9][a-z0-9-]{0,62}$/;
const webPath = /^\/web(?:\/[\w.~-]+)*\/?$/;
const apiPath = /^\/api(?:\/[\w.~-]+)+\/?$/;
const apiMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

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

export function consolePageLink(url: string, origin: string, prefix: string, readOnly?: true): URL | undefined {
	if (!URL.canParse(url)) return undefined;
	const parsed = new URL(url);
	if (parsed.origin !== origin || parsed.username || parsed.password) return undefined;
	const request = (readOnly ? surveyConsoleRequest : consoleRequest)(
		"GET",
		parsed.pathname + parsed.search,
		prefix,
		true,
	);
	return request?.kind === "page" ? parsed : undefined;
}
