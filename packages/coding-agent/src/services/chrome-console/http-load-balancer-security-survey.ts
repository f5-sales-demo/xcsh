import { isDeepStrictEqual } from "node:util";
import { alertsHistoryAggregationPath, validAlertsHistoryRead } from "./alerts-history-survey";
import { validWaapDashboardRead } from "./waap-survey";

const views = new Map([
	["distributed-apps", "load_balancers/http"],
	["multi-cloud-app-connect", "overview/applications/http"],
	["web-app-and-api-protection", "overview/security/http"],
]);
const securityMonitoring =
	/^\/web\/workspaces\/([a-z-]+)\/namespaces\/(\{ns\}|[a-z][a-z0-9-]{0,62})\/([a-z_/]+)\/ves-io-http-loadbalancer-(\{name\}|[\w.-]+)\/security_monitoring\/(alerts|app_firewall|bot_defense|ddos|endpoints|malicious_users|request|security_analytics(?:\/(?:events|incidents))?)$/;

export function httpLoadBalancerSecurityView(path: string) {
	const match = securityMonitoring.exec(path);
	if (!match || views.get(match[1]!) !== match[3]) return;
	const view = match[5]!;
	const landing = view === "security_analytics" ? path + "/events" : path;
	return { namespace: match[2]!, name: match[4]!, view, landing };
}

type View = NonNullable<ReturnType<typeof httpLoadBalancerSecurityView>>;
type Read =
	| "inventory"
	| "alerts-history"
	| "saved-filters"
	| "event-aggregation"
	| "events"
	| "endpoint-stats"
	| "endpoint-security-config"
	| "ddos-alerts"
	| "ddos-request-rate"
	| "access-logs"
	| "access-aggregation"
	| "incidents"
	| "suspicious-user-logs";

const monitoringTabs: Record<string, readonly string[]> = {
	alerts: ["Alerts"],
	bot_defense: ["Bot Defense"],
	ddos: ["DDoS"],
	endpoints: ["API Endpoints"],
	malicious_users: ["Malicious Users"],
	request: ["Requests"],
	security_analytics: ["Security Analytics", "Events"],
	"security_analytics/events": ["Security Analytics", "Events"],
	"security_analytics/incidents": ["Security Analytics", "Incidents"],
};

export function httpSecurityTabs(view: View): readonly string[] {
	return monitoringTabs[view.view] ?? [];
}

const savedFilterContexts: Record<string, string> = {
	app_firewall: "security_monitoring_http_dashboard",
	request: "security_monitoring_http_request",
	security_analytics: "security_monitoring_http_analytics_events",
	"security_analytics/events": "security_monitoring_http_analytics_events",
	"security_analytics/incidents": "security_monitoring_http_analytics_incidents",
};
const eventFilters = /^sec_event_type(?:=|=~)"[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*"(?:,api_endpoint!="UNKNOWN")?$/;

export function httpSecurityReads(prefix: string, view: View) {
	const config = `${prefix}/api/config/namespaces/${view.namespace}`;
	const data = `${prefix}/api/data/namespaces/${view.namespace}`;
	const events = `${data}/app_security/events`;
	const reads = new Map<string, Read>([[`${config}/application_inventory`, "inventory"]]);
	if (savedFilterContexts[view.view]) reads.set(`${config}/filter_sets/find`, "saved-filters");
	switch (view.view) {
		case "alerts":
			reads.set(alertsHistoryAggregationPath(prefix, view.namespace), "alerts-history");
			break;
		case "ddos":
			reads.set(alertsHistoryAggregationPath(prefix, view.namespace), "ddos-alerts");
			reads.set(`${data}/graph/service`, "ddos-request-rate");
			break;
		case "endpoints":
			reads.set(`${config}/http_loadbalancers/get_security_config`, "endpoint-security-config");
			break;
		case "malicious_users":
			reads.set(events, "events");
			reads.set(`${data}/app_security/suspicious_user_logs`, "suspicious-user-logs");
			break;
		case "request":
			reads.set(`${data}/access_logs`, "access-logs");
			reads.set(`${data}/access_logs/aggregation`, "access-aggregation");
			break;
		case "security_analytics/incidents":
			reads.set(`${data}/app_security/incidents`, "incidents");
			break;
	}
	if (["app_firewall", "ddos", "security_analytics", "security_analytics/events"].includes(view.view)) {
		reads.set(`${events}/aggregation`, "event-aggregation");
		reads.set(events, "events");
	}
	if (view.view === "app_firewall")
		reads.set(`${prefix}/api/ml/data/namespaces/${view.namespace}/api_endpoints/stats`, "endpoint-stats");
	return reads;
}

function validDdosRequestRate(body: Record<string, unknown>, host: string): boolean {
	const { start_time: start, end_time: end, ...query } = body;
	return (
		typeof start === "string" &&
		typeof end === "string" &&
		/^\d{10}$/.test(start) &&
		/^\d{10}$/.test(end) &&
		Number(start) < Number(end) &&
		isDeepStrictEqual(query, {
			field_selector: { node: { metric: { downstream: ["HTTP_INGRESS_REQUEST_RATE"] } } },
			group_by: ["VHOST", "NAMESPACE"],
			label_filter: [{ label: "LABEL_VHOST", op: "EQ", value: host }],
			step: "auto",
		})
	);
}

function matchesMonitoringQuery(query: string, host: string, view: View): boolean {
	const matcher = `vh_name="${host}"`;
	switch (view.view) {
		case "ddos":
			return query === `{${matcher},sec_event_type=~"ddos_sec_event|dos_sec_event"}`;
		case "malicious_users":
			return query === `{sec_event_type="malicious_user_sec_event",${matcher}}`;
		case "request":
			return (
				query ===
				`{${matcher},vh_type="HTTP-LOAD-BALANCER",user_agent!="Envoy/HC",rsp_code_class=~"1xx|2xx|3xx|4xx|5xx"}`
			);
		case "security_analytics":
		case "security_analytics/events":
			return (
				query ===
				`{${matcher},sec_event_type=~"waf_sec_event|bot_defense_sec_event|api_sec_event|svc_policy_sec_event"}`
			);
		case "security_analytics/incidents":
			return query === `{${matcher}}`;
		default: {
			const suffix = `,${matcher}}`;
			return (
				query === `{${matcher}}` ||
				(query.startsWith("{") && query.endsWith(suffix) && eventFilters.test(query.slice(1, -suffix.length)))
			);
		}
	}
}

function validMonitoringTimeQuery(query: Record<string, unknown>, namespace: string): boolean {
	return validWaapDashboardRead(query, "data/app_security/events/aggregation", namespace);
}

function validSuspiciousUserLogQuery(body: Record<string, unknown>, host: string, namespace: string): boolean {
	const prefix = `{vh_name="${host}",messageid="`;
	const query = body.query;
	return (
		typeof query === "string" &&
		query.startsWith(prefix) &&
		/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"}$/i.test(query.slice(prefix.length)) &&
		validMonitoringTimeQuery(body, namespace)
	);
}

export function suspiciousUserLogHasNoSubject(body: Record<string, unknown>, view: View): boolean {
	return view.view === "malicious_users" && validSuspiciousUserLogQuery(body, "undefined", view.namespace);
}

export function validHttpSecurityRead(body: Record<string, unknown>, read: Read, view: View): boolean {
	const fields = Object.keys(body).length;
	if (read === "inventory") return fields === 0;
	const host = `ves-io-http-loadbalancer-${view.name}`;
	if (read === "ddos-request-rate") return validDdosRequestRate(body, host);
	if (body.namespace !== view.namespace) return false;
	if (read === "saved-filters") {
		const keys = body.context_keys;
		return fields === 2 && Array.isArray(keys) && keys.length === 1 && keys[0] === savedFilterContexts[view.view];
	}
	if (read === "endpoint-security-config")
		return fields === 2 && isDeepStrictEqual(body.http_loadbalancers_list, { http_loadbalancer: [view.name] });
	if (read === "alerts-history")
		return validAlertsHistoryRead(body, { namespace: view.namespace, span: 300_000, filter: `{vh_name="${host}"}` });
	if (read === "endpoint-stats") {
		const hosts = body.vhosts_filter;
		return (
			validWaapDashboardRead(body, "ml/data/api_endpoints/stats", view.namespace) &&
			Array.isArray(hosts) &&
			hosts.length === 1 &&
			hosts[0] === host
		);
	}
	const validTimeQuery = (query: Record<string, unknown>) => validMonitoringTimeQuery(query, view.namespace);
	if (read === "ddos-alerts") {
		const { filter, ...query } = body;
		return (
			filter === `{vh_name="${host}",alertname="L7DDoS",status="firing"}` &&
			!Object.hasOwn(query, "query") &&
			validTimeQuery({ ...query, query: filter }) &&
			isDeepStrictEqual(query.aggs, { dateAggregation_auto: { date_aggregation: { step: "auto" } } })
		);
	}
	const query = body.query;
	if (typeof query !== "string") return false;
	if (read === "suspicious-user-logs") return validSuspiciousUserLogQuery(body, host, view.namespace);
	if (!matchesMonitoringQuery(query, host, view)) return false;
	if (read === "incidents")
		return fields === 4 && !Object.hasOwn(body, "aggs") && validTimeQuery({ ...body, aggs: {} });
	if (read !== "events" || view.view !== "app_firewall") return validTimeQuery(body);
	const { limit, ...eventQuery } = body;
	return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 && validTimeQuery(eventQuery);
}
