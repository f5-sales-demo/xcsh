import { apiFields, safeApiText } from "../tools/xcsh-api-presentation";
import { auditMatching } from "./xcsh-audit-cursors";

type Bucket = { key: string; count: string };
const MAX_BUCKETS = 100;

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
