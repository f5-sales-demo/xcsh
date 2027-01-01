const reportHistory =
	/^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/manage\/reports\/report_history$/;

export function botReportHistoryNamespace(path: string): string | undefined {
	return reportHistory.exec(path)?.[1];
}

export function botReportHistoryReadPath(prefix: string, namespace: string): string {
	return `${prefix}/api/report/namespaces/${namespace}/report_configs/list-reports-history`;
}
