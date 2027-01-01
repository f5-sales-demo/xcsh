import { isInventoryObjectName } from "../http-load-balancer-inventory";

const tcpList = "/web/workspaces/distributed-apps/namespaces/default/load_balancers/tcp";

type TcpSurveyView = {
	view: "list" | "alerts" | "clients" | "dashboard" | "metrics" | "origin_servers" | "request" | "traffic";
	name?: string;
	reads: readonly string[];
	refusedReports: readonly string[];
};

export function tcpLoadBalancerSurvey(path: string, prefix: string): TcpSurveyView | undefined {
	const data = prefix + "/api/data/namespaces/default";
	if (path === tcpList)
		return {
			view: "list",
			reads: [prefix + "/api/config/namespaces/default/tcp_loadbalancers"],
			refusedReports: [],
		};
	if (!path.startsWith(tcpList + "/")) return;
	const [name, view, ...rest] = path.slice(tcpList.length + 1).split("/");
	if (!name || !isInventoryObjectName(name) || rest.length) return;
	const graph = data + "/graph/service";
	switch (view) {
		case "alerts":
			return { view, name, reads: [data + "/alerts"], refusedReports: [] };
		case "clients":
			return { view, name, reads: [], refusedReports: [graph + "/node/instances"] };
		case "metrics":
		case "origin_servers":
		case "request":
		case "traffic":
			return { view, name, reads: [], refusedReports: [] };
		case "dashboard": {
			const layout = prefix + "/api/web/custom/namespaces/default/dashboards/vhost-tcp-lb-dashboard";
			return {
				view,
				name,
				reads: [layout + "/layouts", layout + "/current_layout"],
				refusedReports: [
					graph + "/node/instances",
					graph,
					data + "/service_policy/latency",
					data + "/service_policy/hits",
				],
			};
		}
	}
}
