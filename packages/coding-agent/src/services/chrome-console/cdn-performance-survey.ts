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
