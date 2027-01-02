const dashboard = "/web/workspaces/dns-management/overview/performance/dashboard";
export const DNS_PERFORMANCE_REQUESTS = "/web/workspaces/dns-management/overview/performance/requests";
const dnsZones = "/web/workspaces/dns-management/overview/dns_zones";
const primaryZones = `${dnsZones}/primary`;
const metrics = "/api/data/namespaces/system/dns_zones/metrics";
const requestLogs = "/api/data/namespaces/system/dns_zones/request_logs";
const day = 86_400;
const responseCodeFilter = '{RESPONSE_CODE=~"NOERROR|SERVFAIL|NXDOMAIN|REFUSED|FORMERR|NOTAUTH"}';

const chartQueries = new Set([
	"86400s/DNS_ZONE_NAME/",
	"86400s/COUNTRY_CODE/",
	"86400s/DOMAIN/10",
	"86400s/QUERY_TYPE/10",
	"auto/RESPONSE_CODE/6",
	"auto/QUERY_TYPE/6",
	"86400s/QUERY_TYPE/",
	"auto/QUERY_TYPE/",
]);

type DnsPerformanceRoute = typeof dashboard | typeof DNS_PERFORMANCE_REQUESTS;
type DnsPerformanceOperation = "dashboard-metrics" | "requests-metrics" | "primary-zone-metrics" | "request-logs";

export function dnsPrimaryZonesLanding(path: string) {
	return path === dnsZones || path === primaryZones ? primaryZones : undefined;
}

export function dnsPerformanceRoute(path: string): path is DnsPerformanceRoute {
	return path === dashboard || path === DNS_PERFORMANCE_REQUESTS;
}

export function dnsPerformanceReadPaths(prefix: string, view?: DnsPerformanceRoute | typeof primaryZones): string[] {
	return view === dashboard || view === primaryZones ? [prefix + metrics] : [prefix + metrics, prefix + requestLogs];
}

export function dnsPerformanceOperation(
	prefix: string,
	path: string,
	endpoint: string,
): DnsPerformanceOperation | undefined {
	if (path === dashboard && endpoint === prefix + metrics) return "dashboard-metrics";
	if (path === primaryZones && endpoint === prefix + metrics) return "primary-zone-metrics";
	if (path === DNS_PERFORMANCE_REQUESTS && endpoint === prefix + metrics) return "requests-metrics";
	if (path === DNS_PERFORMANCE_REQUESTS && endpoint === prefix + requestLogs) return "request-logs";
}

export function validDnsPerformanceRead(body: Record<string, unknown>, operation: DnsPerformanceOperation): boolean {
	const { namespace, filter, start_time: start, end_time: end, step, group_by: group, limit } = body;
	if (
		namespace !== "system" ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!/^\d{10}$/.test(start) ||
		!/^\d{10}$/.test(end) ||
		Number(end) - Number(start) !== day ||
		Number(end) > Date.now() / 1000 + 120
	)
		return false;
	const fields = Object.keys(body).length;
	if (operation === "request-logs") return fields === 4 && filter === responseCodeFilter;
	if (
		fields !== (limit === undefined ? 6 : 7) ||
		filter !== "" ||
		typeof step !== "string" ||
		!Array.isArray(group) ||
		group.length !== 1 ||
		typeof group[0] !== "string" ||
		(limit !== undefined && !Number.isInteger(limit))
	)
		return false;
	if (operation === "requests-metrics") return step === "0s" && group[0] === "RESPONSE_CODE" && limit === undefined;
	if (operation === "primary-zone-metrics")
		return step === "86400s" && group[0] === "DNS_ZONE_NAME" && limit === undefined;
	return chartQueries.has(`${step}/${group[0]}/${limit ?? ""}`);
}
