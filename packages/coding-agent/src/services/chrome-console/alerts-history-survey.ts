const historySuffix = ";scope=all";
const alertRoutes = new Set([
	"/web/workspaces/audit-logs-and-alerts/notifications/alerts",
	"/web/workspaces/big-ip-utilities/notifications/alerts",
]);
const scopedAlertsRoute =
	/^\/web\/workspaces\/(bot-defense|content-delivery-network)\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/notifications\/alerts$/;

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function alertsHistoryScope(path: string) {
	const base = path.endsWith(historySuffix) ? path.slice(0, -historySuffix.length) : path;
	const scoped = scopedAlertsRoute.exec(base);
	const landing = base + historySuffix;
	if (scoped) {
		const cdn = scoped[1] === "content-delivery-network";
		return {
			landing,
			namespace: scoped[2]!,
			span: cdn ? 300_000 : 3_600_000,
			verifyOnOpen: true,
			requireAllTab: cdn,
		};
	}
	if (alertRoutes.has(base))
		return { landing, namespace: "system", span: 300_000, verifyOnOpen: false, requireAllTab: false };
}

export function alertsHistoryAggregationPath(prefix: string, namespace: string): string {
	return `${prefix}/api/data/namespaces/${namespace}/alerts/history/aggregation`;
}

function exactObject(value: unknown, keys: number): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys;
}

export function validAlertsHistoryRead(
	body: Record<string, unknown>,
	scope: { namespace: string; span: number; filter?: string },
): boolean {
	const { namespace, filter, start_time: start, end_time: end, aggs } = body;
	if (
		Object.keys(body).length !== 5 ||
		namespace !== scope.namespace ||
		filter !== (scope.filter ?? "") ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!timestamp.test(start) ||
		!timestamp.test(end) ||
		Date.parse(end) - Date.parse(start) !== scope.span ||
		Date.parse(end) > Date.now() + 120_000 ||
		!exactObject(aggs, 1) ||
		!exactObject(aggs.dateAggregation_auto, 1)
	)
		return false;
	const dates = aggs.dateAggregation_auto.date_aggregation;
	if (!exactObject(dates, 2) || dates.step !== "auto" || !exactObject(dates.sub_aggs, 1)) return false;
	const severity = dates.sub_aggs.SEVERITY_;
	return (
		exactObject(severity, 1) &&
		exactObject(severity.field_aggregation, 1) &&
		severity.field_aggregation.field === "SEVERITY"
	);
}
