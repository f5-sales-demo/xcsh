import { AUDIT_LOGS, surveyFilter, surveyFilterValue } from "./routes";

const bigIpAudit = "/web/workspaces/big-ip-utilities/notifications/audit_logs";
const platformEvents = "/web/workspaces/audit-logs-and-alerts/notifications/events";
const botAudit = /^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/notifications\/audit-logs$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

type AuditSurveyScope = {
	kind: "audit" | "events";
	namespace: string;
	seconds: number;
	range: string;
	filtered: boolean;
	query?: string;
};

const hourlyAudit: AuditSurveyScope = {
	kind: "audit",
	namespace: "system",
	seconds: 3600,
	range: "1 hour",
	filtered: false,
};

export function auditLogSurveyScope(path: string): AuditSurveyScope | undefined {
	if (path === AUDIT_LOGS || path === bigIpAudit) return hourlyAudit;
	if (path === `${AUDIT_LOGS};dateTime=604800;logsFilter=${surveyFilter}`)
		return {
			...hourlyAudit,
			seconds: 604800,
			range: "7 days",
			filtered: true,
			query: `{req_id="${surveyFilterValue}"}`,
		};
	if (path === platformEvents) return { ...hourlyAudit, kind: "events", query: '{internal="false"}' };
	const namespace = botAudit.exec(path)?.[1];
	if (namespace) return { ...hourlyAudit, namespace, query: '{dst=~"S:sed|S:josef"}' };
}

export function auditLogQueryPaths(prefix: string, namespace = "system"): readonly [string, string] {
	const query = `${prefix}/api/data/namespaces/${namespace}/audit_logs`;
	return [query, `${query}/aggregation`];
}

export function auditSurveyReadPaths(prefix: string, scope: AuditSurveyScope): readonly string[] {
	return scope.kind === "events"
		? [`${prefix}/api/data/namespaces/${scope.namespace}/platform_events`]
		: auditLogQueryPaths(prefix, scope.namespace);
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
	scope: AuditSurveyScope,
	aggregation: boolean,
): boolean {
	const { start_time: start, end_time: end, aggs } = body;
	if (
		body.namespace !== scope.namespace ||
		(scope.query === undefined ? Object.hasOwn(body, "query") : body.query !== scope.query) ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!timestamp.test(start) ||
		!timestamp.test(end) ||
		Date.parse(end) - Date.parse(start) !== scope.seconds * 1000 ||
		Date.parse(end) > Date.now() + 120_000
	)
		return false;
	const fields = Object.keys(body).length;
	if (scope.kind === "events") return !aggregation && fields === 5 && body.sort === "DESCENDING";
	if (fields !== 4 + Number(scope.query !== undefined) + Number(!aggregation) || !record(aggs)) return false;
	return aggregation
		? !Object.hasOwn(body, "sort") && datesAggregation(aggs)
		: body.sort === "DESCENDING" && Object.keys(aggs).length === 0;
}
