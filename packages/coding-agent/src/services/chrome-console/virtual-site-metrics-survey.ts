const operations = {
	pod: "/workloads/usage",
	persistent_volume_claim: "/virtual_k8s/pvc/metrics",
} as const;
type VirtualSiteMetricsView = keyof typeof operations;

export function isVirtualSiteMetricsView(view: string): view is VirtualSiteMetricsView {
	return Object.hasOwn(operations, view);
}

export function virtualSiteMetricsPath(prefix: string, namespace: string, view: VirtualSiteMetricsView): string {
	return prefix + "/api/data/namespaces/" + namespace + operations[view];
}

export function virtualSiteMetricsPaths(prefix: string, namespace: string): string[] {
	return (Object.keys(operations) as VirtualSiteMetricsView[]).map(view =>
		virtualSiteMetricsPath(prefix, namespace, view),
	);
}

export function validVirtualSiteMetricsRead(
	body: Record<string, unknown>,
	namespace: string,
	view: VirtualSiteMetricsView,
): boolean {
	const { filter, step, start_time: start, end_time: end, group_by: group, field_selector: metrics } = body;
	if (
		Object.keys(body).length !== 7 ||
		filter !== "" ||
		(step !== "3600s" && step !== "5m") ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!/^\d{10}$/.test(start) ||
		!/^\d{10}$/.test(end) ||
		Number(end) - Number(start) !== 3600 ||
		Number(end) > Date.now() / 1000 + 120 ||
		!Array.isArray(group) ||
		group.length !== 1 ||
		!Array.isArray(metrics) ||
		metrics.length !== 2
	)
		return false;
	return view === "pod"
		? group[0] === "POD" &&
				metrics[0] === "CPU_USAGE" &&
				metrics[1] === "MEMORY_USAGE" &&
				body.include_system_workloads === false
		: group[0] === "PVC" &&
				metrics[0] === "PVC_USAGE" &&
				metrics[1] === "PVC_CAPACITY" &&
				body.namespace === namespace;
}
