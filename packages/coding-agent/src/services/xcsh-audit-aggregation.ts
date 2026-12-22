import { apiFields, safeApiText } from "../tools/xcsh-api-presentation";
import { auditMatching } from "./xcsh-audit-cursors";
import { auditNamespaceError } from "./xcsh-audit-history";
import { type AuditWindow, boundAuditWindow, MIN_AUDIT_WINDOW_MS, wholeUtc } from "./xcsh-audit-window";

type Bucket = { key: string; count: string };
const MAX_BUCKETS = 100;

export function auditUserCountsRequest(namespace: string, window: AuditWindow, now = Date.now()) {
	const error = auditNamespaceError(namespace);
	if (error) return { error };
	if (!wholeUtc(window.startTime) || !wholeUtc(window.endTime) || window.startTime >= window.endTime)
		return { error: "Use increasing UTC timestamps (YYYY-MM-DDTHH:mm:ssZ)." };
	if (Date.parse(window.endTime) - Date.parse(window.startTime) < MIN_AUDIT_WINDOW_MS)
		return { error: "XC audit queries require a window of at least ten seconds." };
	const bounded = boundAuditWindow(window, now);
	if ("error" in bounded) return bounded;
	return {
		path: `/api/data/namespaces/${namespace}/audit_logs/aggregation`,
		payload: {
			namespace,
			query: "{}",
			start_time: bounded.startTime,
			end_time: bounded.endTime,
			aggs: { by_user: { field_aggregation: { field: "USER", topk: MAX_BUCKETS } } },
		},
		requestedWindow: bounded.requestedWindow,
	};
}

function bucketKey(value: unknown): string | undefined {
	const text = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
	if (
		typeof text === "string" &&
		/^[\p{L}\p{N}][\p{L}\p{N} ._@:+/-]{0,159}$/u.test(text) &&
		safeApiText(text) === text
	)
		return text;
}

/** Expose only count evidence from a field aggregation. Other aggregate types can contain raw values. */
export function safeAuditAggregation(body: Record<string, unknown>) {
	const total = auditMatching(body.total_hits);
	const groups = Object.entries(apiFields(body.aggs) ?? {});
	const aggs = Object.fromEntries(
		groups.slice(0, 10).flatMap(([name, raw]) => {
			if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return [];
			const group = apiFields(raw);
			const field = apiFields(group?.field_aggregation);
			if (!field) return [];
			const values = Array.isArray(field.buckets)
				? field.buckets.map(value => [undefined, value] as const)
				: Object.entries(apiFields(field.buckets) ?? {});
			const buckets: Bucket[] = [];
			const seen = new Set<string>();
			for (const [mapKey, value] of values.slice(0, MAX_BUCKETS)) {
				const entry = apiFields(value);
				const key = bucketKey(entry?.key_as_string ?? entry?.key ?? mapKey);
				const count = auditMatching(entry?.doc_count ?? entry?.count);
				if (key === undefined || count === undefined || seen.has(key)) continue;
				buckets.push({ key, count });
				seen.add(key);
			}
			const other = auditMatching(field.sum_other_doc_count);
			const coverage =
				total !== undefined &&
				buckets.length === values.length &&
				(other === "0" || field.sum_other_doc_count === undefined) &&
				buckets.reduce((sum, item) => sum + BigInt(item.count), 0n) === BigInt(total)
					? "complete"
					: "partial";
			return [[name, { buckets, coverage, ...(other !== undefined && { other }) }]];
		}),
	);
	return { total_hits: total, aggs, ...(Object.keys(aggs).length !== groups.length && { omittedAggregations: true }) };
}
