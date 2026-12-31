import { AUDIT_LOGS, surveyFilter, surveyFilterValue } from "./routes";

const namespace = "system";
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function auditLogSurveyScope(path: string) {
	if (path === AUDIT_LOGS) return { seconds: 3600, range: "1 hour", filtered: false };
	if (path === `${AUDIT_LOGS};dateTime=604800;logsFilter=${surveyFilter}`)
		return { seconds: 604800, range: "7 days", filtered: true };
	return undefined;
}

export function auditLogQueryPaths(prefix: string): readonly [string, string] {
	const query = `${prefix}/api/data/namespaces/${namespace}/audit_logs`;
	return [query, `${query}/aggregation`];
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function datesAggregation(value: Record<string, unknown>) {
	const auto = value.dateAggregation_auto;
	if (Object.keys(value).length !== 1 || !record(auto) || Object.keys(auto).length !== 1) return false;
	const dates = auto.date_aggregation;
	return record(dates) && Object.keys(dates).length === 1 && dates.step === "auto";
}

export function validAuditLogRead(
	body: Record<string, unknown>,
	scope: NonNullable<ReturnType<typeof auditLogSurveyScope>>,
	aggregation: boolean,
): boolean {
	const { start_time: start, end_time: end, aggs } = body;
	if (
		body.namespace !== namespace ||
		Object.keys(body).length !== 4 + Number(scope.filtered) + Number(!aggregation) ||
		(scope.filtered ? body.query !== `{req_id="${surveyFilterValue}"}` : Object.hasOwn(body, "query")) ||
		!record(aggs) ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!timestamp.test(start) ||
		!timestamp.test(end) ||
		Date.parse(end) - Date.parse(start) !== scope.seconds * 1000 ||
		Date.parse(end) > Date.now() + 120_000
	)
		return false;
	return aggregation
		? !Object.hasOwn(body, "sort") && datesAggregation(aggs)
		: body.sort === "DESCENDING" && Object.keys(aggs).length === 0;
}
