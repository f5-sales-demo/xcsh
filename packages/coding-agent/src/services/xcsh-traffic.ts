import type { AgentToolResult } from "@f5-sales-demo/pi-agent-core";
import type { XcshApiToolDetails } from "../tools/xcsh-api";
import { apiFields, parseApiJson } from "../tools/xcsh-api-presentation";

type TrafficInput = {
	namespace: string;
	loadBalancer: string;
	startTime: string;
	endTime: string;
	splitTime?: string;
};
type ApiResult = AgentToolResult<XcshApiToolDetails> & { isError?: boolean };
type Read = (method: "GET" | "POST", path: string, payload?: unknown) => Promise<ApiResult>;
type Window = { start: string; end: string };
type Bucket = { key: string; count: number };

export type XcshTrafficReport = {
	namespace: string;
	loadBalancer: string;
	filter: string;
	sources: {
		label: string;
		window: Window;
		path: string;
		status: number;
		requestId?: string;
		coverage: "complete" | "partial" | "unavailable";
		matching?: number;
		buckets: Bucket[];
	}[];
};

function utcSecond(value: string): number {
	if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return NaN;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) && new Date(timestamp).toISOString().replace(".000Z", "Z") === value
		? timestamp
		: NaN;
}

function nonnegativeInteger(value: unknown): number | undefined {
	if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return;
	const number = Number(value);
	return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function responseBody(result: ApiResult): ReturnType<typeof apiFields> {
	if (result.isError || !result.details || result.details.status < 200 || result.details.status >= 300) return;
	const text = result.content[0];
	if (text?.type !== "text") return;
	return apiFields(parseApiJson(text.text.split("\n\n", 3)[1] ?? ""));
}

export async function readXcshTraffic(
	input: TrafficInput,
	read: Read,
): Promise<{ report: XcshTrafficReport; details: XcshApiToolDetails } | { error: string }> {
	const { namespace, loadBalancer, startTime, endTime, splitTime } = input;
	const resourceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
	if (!resourceName.test(namespace) || !resourceName.test(loadBalancer) || namespace === "system") {
		return { error: "Provide the exact HTTP load balancer name and its concrete namespace." };
	}
	const start = utcSecond(startTime);
	const end = utcSecond(endTime);
	const split = splitTime === undefined ? undefined : utcSecond(splitTime);
	if (!(start < end) || (split !== undefined && !(start < split && split < end))) {
		return { error: "Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ), with the split inside the window." };
	}
	const lb = await read("GET", `/api/config/namespaces/${namespace}/http_loadbalancers/${loadBalancer}`);
	const metadata = apiFields(responseBody(lb)?.metadata);
	if (!lb.details || metadata?.namespace !== namespace || metadata.name !== loadBalancer) {
		return {
			error: `Could not verify HTTP load balancer ${namespace}/${loadBalancer} (HTTP ${lb.details?.status || "unavailable"}).`,
		};
	}

	const filter = `{vh_name=${JSON.stringify(`ves-io-http-loadbalancer-${loadBalancer}`)}}`;
	const summarize = async (label: string, route: string, field: string, window: Window) => {
		const path = `/api/data/namespaces/${namespace}/${route}/aggregation`;
		const result = await read("POST", path, {
			namespace,
			query: filter,
			start_time: window.start,
			end_time: window.end,
			aggs: { breakdown: { field_aggregation: { field, topk: 100 } } },
		});
		const body = responseBody(result);
		const aggregation = apiFields(apiFields(body?.aggs)?.breakdown);
		const fieldAggregation = apiFields(aggregation?.field_aggregation);
		const matching = nonnegativeInteger(body?.total_hits);
		const raw = aggregation?.buckets ?? fieldAggregation?.buckets;
		const rows = Array.isArray(raw)
			? raw
			: Object.entries(apiFields(raw) ?? {}).map(([key, value]) => ({ key, ...apiFields(value) }));
		const counts = new Map<string, number>();
		for (const row of rows) {
			const bucket = apiFields(row);
			const key = bucket?.key_as_string ?? bucket?.key;
			const count = nonnegativeInteger(bucket?.count ?? bucket?.doc_count);
			if ((typeof key === "string" || typeof key === "number") && String(key) && count !== undefined) {
				counts.set(String(key), count);
			}
		}
		const buckets = Array.from(counts, ([key, count]) => ({ key, count }));
		const other = nonnegativeInteger(aggregation?.sum_other_doc_count ?? fieldAggregation?.sum_other_doc_count);
		const complete =
			matching !== undefined &&
			buckets.length === rows.length &&
			buckets.reduce((sum, bucket) => sum + bucket.count, 0) === matching &&
			!other;
		const coverage = !body ? "unavailable" : complete ? "complete" : "partial";
		return {
			label,
			window,
			path,
			status: result.details?.status ?? 0,
			requestId: result.details?.requestId,
			matching,
			buckets,
			coverage,
		} satisfies XcshTrafficReport["sources"][number];
	};
	const whole = { start: startTime, end: endTime };
	const traffic = (label: string, window: Window) => summarize(label, "access_logs", "RSP_CODE", window);
	// The access log API uses inclusive UTC bounds. Write the instant immediately before the split.
	const sources = await Promise.all(
		splitTime === undefined || split === undefined
			? [
					traffic("HTTP response codes", whole),
					summarize("Security event types", "app_security/events", "SEC_EVENT_TYPE", whole),
				]
			: [
					traffic("Before · HTTP response codes", {
						start: startTime,
						end: new Date(split - 1000).toISOString().replace(".000Z", ".999999999Z"),
					}),
					traffic("After · HTTP response codes", { start: splitTime, end: endTime }),
				],
	);
	return { report: { namespace, loadBalancer, filter, sources }, details: lb.details };
}
