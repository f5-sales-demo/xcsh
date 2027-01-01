const httpMonitorView =
	/^\/web\/workspaces\/observability\/namespaces\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)\/synthetic-monitors\/http-monitors\/(?:dashboard|all-monitors)$/;
const healthEndpoint = /^\/api\/observability\/synthetic_monitor\/namespaces\/[a-z0-9-]+\/http-monitors-health\/?$/;
const monitorName = /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function httpMonitorViewNamespace(path: string): string | undefined {
	return httpMonitorView.exec(path)?.[1];
}

export function allHttpMonitorsPath(namespace: string): string {
	return `/web/workspaces/observability/namespaces/${namespace}/synthetic-monitors/http-monitors/all-monitors`;
}

export function isHttpMonitorHealthReadPath(path: string): boolean {
	return healthEndpoint.test(path);
}

export function httpMonitorHealthReadPath(prefix: string, namespace: string): string {
	return `${prefix}/api/observability/synthetic_monitor/namespaces/${namespace}/http-monitors-health`;
}

// The dashboard submits the selected namespace's monitor names to GetHTTPMonitorHealth.
export function validHttpMonitorHealthRead(body: Record<string, unknown>): boolean {
	const names = body.monitor_names;
	return (
		Object.keys(body).length === 1 &&
		Array.isArray(names) &&
		names.length > 0 &&
		names.every(name => typeof name === "string" && monitorName.test(name))
	);
}
