// The browser and the proxy share this initial Console route policy.
export const HOME = "/web/home";
export const AUDIT_LOGS = "/web/workspaces/audit-logs-and-alerts/notifications/audit_logs";
export const SESSION_COOKIE = "xcsh_console";
const pages = new Set([HOME, AUDIT_LOGS]);
const tenantPattern = /^\/managed_tenant\/[a-z0-9][a-z0-9-]{0,62}$/;
const namespace = "[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}";

const apiGets = [
	"/api/config/namespaces",
	"/api/web/namespaces",
	"/api/web/custom/namespaces/system/whoami",
	"/api/web/custom/namespaces/system/tenant",
	"/api/web/namespaces/system/tenant",
	"/api/web/namespaces/system/quota/limits",
	"/api/web/static/namespaces/system/tenant/settings/tenant/image",
	"/api/config/namespaces/shared/known_labels",
	"/api/config/namespaces/shared/known_label_keys",
];
const apiPatterns = [
	new RegExp(`^/api/config/namespaces/${namespace}$`),
	new RegExp(`^/api/web/namespaces/shared/static_components/${namespace}$`),
];
const auditRead = new RegExp(`^/api/data/namespaces/${namespace}/audit_logs(?:/aggregation|/scroll)?$`);
const accessRead = new RegExp(`^/api/web/namespaces/${namespace}/evaluate-(?:batch-)?api-access$`);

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
	if (method === "GET" && scoped && pages.has(scoped)) return { path: canonical, query, kind: "page" };
	if (matrixStart >= 0) return undefined;
	if (method === "GET" && /^(?:\/cdn\/[\w./-]+|\/favicon\.ico)$/.test(canonical)) {
		return { path: canonical, query, kind: "asset" };
	}
	if (
		scoped &&
		((method === "GET" && (apiGets.includes(scoped) || apiPatterns.some(pattern => pattern.test(scoped)))) ||
			(method === "POST" && (auditRead.test(scoped) || accessRead.test(scoped))) ||
			(method === "PUT" && scoped === "/api/web/namespaces/system/catalogs"))
	) {
		return { path: canonical, query, kind: "api" };
	}
	return undefined;
}

export function consolePageLink(url: string, origin: string, prefix: string): URL | undefined {
	if (!URL.canParse(url)) return undefined;
	const parsed = new URL(url);
	if (parsed.origin !== origin || parsed.username || parsed.password) return undefined;
	return consoleRequest("GET", parsed.pathname + parsed.search, prefix, true)?.kind === "page" ? parsed : undefined;
}
