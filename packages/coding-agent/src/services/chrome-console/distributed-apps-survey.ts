import { ACCESS_LOG_REPORT, accessLogQueryPaths, siteMapGraphPaths, withoutSurveyViewState } from "./routes";

const base = "/web/workspaces/distributed-apps/namespaces/default";
const mesh = `${base}/mesh/service_mesh/default`;
const traffic = `${base}/sites/app_traffic`;

type Read = "service" | "site" | "accessLogs" | "accessLogAggregation";
type View = { marker: string; reads: readonly Read[]; landing?: string };

const trafficGraph: View = {
	marker: "vs-stellar-app-traffic vs-stellar-traffic-graph",
	reads: ["site", "service"],
	landing: `${traffic}/graph`,
};
const views = new Map<string, View>([
	[`${mesh}/alerts`, { marker: "vs-stellar-service-mesh-alerts vs-stellar-node-alerts-table", reads: [] }],
	[
		`${mesh}/connections`,
		{ marker: "vs-stellar-service-mesh-request", reads: ["accessLogs", "accessLogAggregation"] },
	],
	[`${mesh}/dashboard`, { marker: "vs-stellar-service-mesh-dashboard", reads: ["service"] }],
	[`${mesh}/endpoints`, { marker: "vs-stellar-service-mesh vs-stellar-endpoints", reads: ["service"] }],
	[`${mesh}/graph`, { marker: "vs-stellar-service-mesh-graph", reads: ["service"] }],
	[`${mesh}/metrics`, { marker: "vs-stellar-service-mesh-metrics", reads: ["service"] }],
	[
		`${mesh}/virtual_services`,
		{ marker: "vs-stellar-service-mesh vs-stellar-virtual-services-table", reads: ["service"] },
	],
	[traffic, trafficGraph],
	[`${traffic}/graph`, trafficGraph],
	[`${traffic}/metrics`, { marker: "vs-stellar-app-traffic-metrics", reads: ["site"] }],
	[`${base}/sites/site_list`, { marker: "vs-stellar-site-list-table", reads: ["site", "service"] }],
]);

function family(path: string) {
	return path.startsWith(mesh + "/") ? "mesh" : "sites";
}

export function distributedAppsSurvey(path: string, prefix: string) {
	const view = views.get(path);
	if (!view) return undefined;
	const [site, service] = siteMapGraphPaths(prefix, "default");
	const [accessLogs, accessLogAggregation] = accessLogQueryPaths(prefix);
	const paths = { site, service, accessLogs, accessLogAggregation };
	return {
		marker: view.marker,
		landing: view.landing ?? path,
		reads: view.reads.map(read => paths[read]),
		observedReads: family(path) === "mesh" ? [service, accessLogs, accessLogAggregation] : [site, service],
	};
}

export function distributedAppsActiveReads(requested: string, active: string, prefix: string) {
	if (!views.has(requested) || family(requested) !== family(active)) return [];
	const canonical = withoutSurveyViewState(active);
	if (active === ACCESS_LOG_REPORT) {
		return [...accessLogQueryPaths(prefix), siteMapGraphPaths(prefix, "default")[1]];
	}
	const view = distributedAppsSurvey(canonical, prefix);
	if (!view || canonical !== view.landing) return [];
	if (canonical === mesh + "/alerts" && canonical !== active) {
		return [siteMapGraphPaths(prefix, "default")[1]];
	}
	return view.reads;
}
