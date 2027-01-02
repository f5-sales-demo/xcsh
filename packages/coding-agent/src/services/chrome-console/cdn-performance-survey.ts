import { isInventoryObjectName } from "../http-load-balancer-inventory";

export const CDN_DISTRIBUTION_PERFORMANCE_REPORT =
	"/web/workspaces/web-app-and-api-protection/namespaces/{ns}/overview/security/cdn/{name}/performance_monitoring/cdn_performance_request";

const report =
	/^\/web\/workspaces\/content-delivery-network\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/monitoring\/performance$/;
const epochSeconds = /^\d+$/;
const requests = ["REQUEST_TOTAL_SUM"];
const aggregates = [
	[requests, ["HTTP_VERSION"], "900s"],
	[requests, ["TLS_VERSION"], "900s"],
	[requests, ["REQUEST_COUNTRY"], "900s"],
	[["REQUEST_TOTAL_SUM", "DATA_OUT_SUM", "REQUEST_4XX_SUM", "REQUEST_5XX_SUM"], ["CDN_DISTRIBUTION_NAME"], "900s"],
	[requests, ["CACHE_HIT_TYPE", "CDN_DISTRIBUTION_NAME"], "900s"],
	[
		["REQUEST_2XX_SUM", "REQUEST_3XX_SUM", "REQUEST_4XX_SUM", "REQUEST_5XX_SUM", "REQUEST_TOTAL_SUM"],
		undefined,
		"900s",
	],
	[["LATENCY_MEAN", "REQUEST_TOTAL_SUM"], ["CACHE_HIT_TYPE"], "900s"],
	[requests, ["CACHE_HIT_TYPE"], "auto"],
	[["DATA_OUT_SUM", "LATENCY_MEAN", "REQUEST_TOTAL_SUM"], ["CACHE_HIT_TYPE"], "900s"],
	[
		["DATA_OUT_SUM", "REQUEST_2XX_SUM", "REQUEST_3XX_SUM", "REQUEST_4XX_SUM", "REQUEST_5XX_SUM", "REQUEST_TOTAL_SUM"],
		undefined,
		"900s",
	],
	[["DATA_OUT_SUM", "REQUEST_TOTAL_SUM"], ["CACHE_HIT_TYPE"], "auto"],
] as const;

export function cdnPerformanceNamespace(path: string): string | undefined {
	return report.exec(path)?.[1];
}

export function cdnPerformanceReadPath(prefix: string, namespace: string): string {
	return `${prefix}/api/cdn/namespaces/${namespace}/cdn_loadbalancer/metrics`;
}

function matchesList(value: unknown, expected: readonly string[]): boolean {
	return (
		Array.isArray(value) && value.length === expected.length && expected.every((item, index) => value[index] === item)
	);
}

export function validCdnPerformanceRead(body: Record<string, unknown>, namespace: string): boolean {
	const { start_time: start, end_time: end, field_selector, group_by, step, filter } = body;
	const grouped = Object.hasOwn(body, "group_by");
	if (
		Object.keys(body).length !== (grouped ? 7 : 6) ||
		body.namespace !== namespace ||
		!Array.isArray(filter) ||
		filter.length !== 0 ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!epochSeconds.test(start) ||
		!epochSeconds.test(end)
	)
		return false;

	const from = Number(start);
	const to = Number(end);
	if (
		!Number.isSafeInteger(from) ||
		from <= 0 ||
		!Number.isSafeInteger(to) ||
		to - from !== 900 ||
		to > Math.floor(Date.now() / 1000) + 120
	)
		return false;

	return aggregates.some(
		([fields, group, interval]) =>
			step === interval && matchesList(field_selector, fields) && (group ? matchesList(group_by, group) : !grouped),
	);
}

const requestsView =
	/^\/web\/workspaces\/content-delivery-network\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/monitoring\/performance\/cdn\/([^/]+)\/requests$/;

type CdnRequestsOperation = "filters" | "logs" | "aggregation";

export function cdnRequestsView(path: string) {
	const match = requestsView.exec(path);
	if (!match || !isInventoryObjectName(match[2]!)) return;
	return { namespace: match[1]!, name: match[2]! };
}

export function cdnRequestsReads(prefix: string, namespace: string): ReadonlyMap<string, CdnRequestsOperation> {
	const logs = `${prefix}/api/data/namespaces/${namespace}/access_logs`;
	return new Map([
		[`${prefix}/api/config/namespaces/${namespace}/filter_sets/find`, "filters"],
		[logs, "logs"],
		[logs + "/aggregation", "aggregation"],
	]);
}

function recordWithSize(value: unknown, size: number): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === size;
}

const cdnRequestFacets = ["COUNTRY", "ASN", "SRC_IP", "TLS_FINGERPRINT"];
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function validCdnRequestsRead(
	body: Record<string, unknown>,
	operation: CdnRequestsOperation,
	view: { namespace: string; name: string },
): boolean {
	if (body.namespace !== view.namespace) return false;
	if (operation === "filters")
		return Object.keys(body).length === 2 && matchesList(body.context_keys, ["performance_monitoring_cdn_request"]);

	const { query, start_time: start, end_time: end, aggs } = body;
	if (
		Object.keys(body).length !== 5 ||
		query !==
			`{vh_name="ves-io-cdn-loadbalancer-${view.name}",vh_type="CDN-LOAD-BALANCER",rsp_code_class=~"1xx|2xx|3xx|4xx|5xx"}` ||
		typeof start !== "string" ||
		typeof end !== "string" ||
		!timestamp.test(start) ||
		!timestamp.test(end) ||
		Date.parse(end) - Date.parse(start) !== 300_000 ||
		Date.parse(end) > Date.now() + 120_000
	)
		return false;
	if (operation === "logs") return recordWithSize(aggs, 0);
	if (!recordWithSize(aggs, 4) && !recordWithSize(aggs, 5)) return false;
	for (const field of cdnRequestFacets) {
		const facet = aggs["fieldAggregation_" + field + "_10"];
		if (
			!recordWithSize(facet, 1) ||
			!recordWithSize(facet.field_aggregation, 2) ||
			facet.field_aggregation.field !== field ||
			facet.field_aggregation.topk !== 10
		)
			return false;
	}
	if (Object.keys(aggs).length === 4) return true;
	const timed = aggs.dateAggregation_auto;
	if (!recordWithSize(timed, 1) || !recordWithSize(timed.date_aggregation, 2)) return false;
	const { step, sub_aggs } = timed.date_aggregation;
	if (step !== "auto" || !recordWithSize(sub_aggs, 1) || !recordWithSize(sub_aggs.RSP_CODE_CLASS_, 1)) return false;
	const codes = sub_aggs.RSP_CODE_CLASS_.field_aggregation;
	return recordWithSize(codes, 1) && codes.field === "RSP_CODE_CLASS";
}
