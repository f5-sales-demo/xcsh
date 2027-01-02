import { alertsHistoryAggregationPath, validAlertsHistoryRead } from "./alerts-history-survey";
import { validWaapDashboardRead } from "./waap-survey";

const views = new Map([
	["distributed-apps", "load_balancers/http"],
	["multi-cloud-app-connect", "overview/applications/http"],
	["web-app-and-api-protection", "overview/security/http"],
]);
const securityMonitoring =
	/^\/web\/workspaces\/([a-z-]+)\/namespaces\/(\{ns\}|[a-z][a-z0-9-]{0,62})\/([a-z_/]+)\/ves-io-http-loadbalancer-(\{name\}|[\w.-]+)\/security_monitoring\/(alerts|app_firewall|bot_defense)$/;

export function httpLoadBalancerSecurityView(path: string) {
	const match = securityMonitoring.exec(path);
	if (!match || views.get(match[1]!) !== match[3]) return;
	return { namespace: match[2]!, name: match[4]!, view: match[5]! };
}

type View = NonNullable<ReturnType<typeof httpLoadBalancerSecurityView>>;
type Read = "inventory" | "alerts-history" | "saved-filters" | "event-aggregation" | "events" | "endpoint-stats";
const eventFilters = /^sec_event_type(?:=|=~)"[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*"(?:,api_endpoint!="UNKNOWN")?$/;

export function httpSecurityReads(prefix: string, view: View) {
	const config = `${prefix}/api/config/namespaces/${view.namespace}`;
	const events = `${prefix}/api/data/namespaces/${view.namespace}/app_security/events`;
	const reads = new Map<string, Read>([[`${config}/application_inventory`, "inventory"]]);
	if (view.view === "alerts") reads.set(alertsHistoryAggregationPath(prefix, view.namespace), "alerts-history");
	if (view.view === "app_firewall") {
		reads.set(`${config}/filter_sets/find`, "saved-filters");
		reads.set(`${events}/aggregation`, "event-aggregation");
		reads.set(events, "events");
		reads.set(`${prefix}/api/ml/data/namespaces/${view.namespace}/api_endpoints/stats`, "endpoint-stats");
	}
	return reads;
}

export function validHttpSecurityRead(body: Record<string, unknown>, read: Read, view: View): boolean {
	const fields = Object.keys(body).length;
	if (read === "inventory") return fields === 0;
	if (body.namespace !== view.namespace) return false;
	if (read === "saved-filters") {
		const keys = body.context_keys;
		return (
			fields === 2 && Array.isArray(keys) && keys.length === 1 && keys[0] === "security_monitoring_http_dashboard"
		);
	}
	const host = `ves-io-http-loadbalancer-${view.name}`;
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
	const matcher = `vh_name="${host}"`;
	const query = body.query;
	const suffix = `,${matcher}}`;
	if (
		typeof query !== "string" ||
		(query !== `{${matcher}}` &&
			(!query.startsWith("{") || !query.endsWith(suffix) || !eventFilters.test(query.slice(1, -suffix.length))))
	)
		return false;
	if (read === "event-aggregation")
		return validWaapDashboardRead(body, "data/app_security/events/aggregation", view.namespace);
	const { limit, ...eventQuery } = body;
	return (
		typeof limit === "number" &&
		Number.isSafeInteger(limit) &&
		limit > 0 &&
		validWaapDashboardRead(eventQuery, "data/app_security/events/aggregation", view.namespace)
	);
}
