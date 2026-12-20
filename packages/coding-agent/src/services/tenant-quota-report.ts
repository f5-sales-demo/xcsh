import { QUOTA_CATEGORIES, type QuotaCategory, type QuotaRow, quotaHeadroom } from "@f5-sales-demo/xcsh-f5-core";
import { endpointStatus, formatInventory, quotaIsTight, type TenantQuotaReport } from "./tenant-quotas";

export const quotaCategoryLabel: Record<QuotaCategory, string> = {
	objects: "Object quotas",
	resources: "Resource quotas",
	apis: "API limits",
};

export type QuotaStatus = "Exhausted" | "Tight" | "Available" | "Reported" | "No finite cap" | "Unknown" | "Conflict";
export type QuotaSort = "Priority" | "Key" | "Used / rate" | "Limit / burst";
export type QuotaExportFormat = "csv" | "json";

const statusOrder: readonly QuotaStatus[] = [
	"Exhausted",
	"Tight",
	"Conflict",
	"Unknown",
	"Available",
	"No finite cap",
	"Reported",
];

export function quotaStatus(row: QuotaRow): QuotaStatus {
	if (row.comparison?.outcome === "conflict") return "Conflict";
	if (row.category === "apis")
		return row.rate == null || row.burst == null || row.unit == null ? "Unknown" : "Reported";
	if (row.maximum === -1) return "No finite cap";
	if (row.used == null || row.maximum == null) return "Unknown";
	const remaining = Math.max(0, row.maximum - row.used);
	if (remaining === 0) return "Exhausted";
	return quotaIsTight(row, remaining) ? "Tight" : "Available";
}

export function sortQuotaRows(rows: QuotaRow[], sort: QuotaSort): QuotaRow[] {
	const numeric = (row: QuotaRow) =>
		(sort === "Used / rate"
			? row.category === "apis"
				? row.rate
				: row.used
			: row.category === "apis"
				? row.burst
				: row.maximum) ?? Number.NEGATIVE_INFINITY;
	return rows.toSorted((a, b) => {
		const key = () => a.key.localeCompare(b.key);
		if (sort === "Key") return key();
		if (sort === "Priority")
			return (
				statusOrder.indexOf(quotaStatus(a)) - statusOrder.indexOf(quotaStatus(b)) ||
				(quotaHeadroom(a) ?? Infinity) - (quotaHeadroom(b) ?? Infinity) ||
				key()
			);
		return numeric(b) - numeric(a) || key();
	});
}

export function quotaCategories(report: TenantQuotaReport): readonly QuotaCategory[] {
	return report.category ? [report.category] : QUOTA_CATEGORIES;
}

export function quotaReportScope(report: TenantQuotaReport): string[] {
	return [
		`Tenant ${report.tenant} · tenant-wide`,
		...(report.targetNamespace ? [`Selected namespace ${report.targetNamespace}`] : []),
		`Observed ${report.observedAt}`,
	];
}

export function quotaDecision(report: TenantQuotaReport): string[] {
	if (report.count === undefined) return [];
	const available = quotaHeadroom(report.rows[0]);
	const verdict =
		available === undefined ? "Capacity unknown" : available >= report.count ? "Fits" : "Insufficient capacity";
	return [
		verdict,
		`Requested ${report.count} · Available ${available ?? "unknown"}${available === undefined ? "" : ` · Shortfall ${Math.max(0, report.count - available)}`}`,
	];
}

export function quotaCategoryCoverage(report: TenantQuotaReport, category: QuotaCategory, total: number): string {
	if (report.usage.status !== 200) return "Unavailable";
	if (report.missingCategories?.includes(category)) return "Missing";
	if (!total && report.missingCategories === undefined && report.completeness.startsWith("Partial")) return "Unknown";
	return "Returned";
}

export function quotaCategoryStatus(report: TenantQuotaReport, category: QuotaCategory, total: number): string {
	const coverage = quotaCategoryCoverage(report, category, total);
	if (coverage === "Unavailable") return total ? "Usage unavailable · configured evidence shown" : "Unavailable";
	if (coverage === "Missing")
		return total ? "Missing from usage · configured evidence shown" : "Missing from usage response";
	if (!total && report.key) return `${report.key} · quota counter unavailable`;
	if (coverage === "Unknown") return "No counters captured";
	return total ? `${total} captured` : "0 counters returned";
}

export function quotaValue(value: number | string | null | undefined): string {
	return value == null ? "unknown" : String(value);
}

export function quotaMaximum(value: QuotaRow["maximum"], compact = false): string {
	return value === -1 ? (compact ? "No cap" : "No finite limit reported") : quotaValue(value);
}

export function quotaRowFields(row: QuotaRow, compact = false): [string, string][] {
	if (row.category === "apis")
		return [
			["Rate", quotaValue(row.rate)],
			["Burst", quotaValue(row.burst)],
			["Unit", quotaValue(row.unit)],
		];
	const fields: [string, string][] = [
		["Used", quotaValue(row.used)],
		["Limit", quotaMaximum(row.maximum, compact)],
	];
	if (row.category === "objects") fields.push(["Remaining", quotaValue(quotaHeadroom(row))]);
	return fields;
}

export function quotaComparisonSummary(report: TenantQuotaReport): string[] {
	if (!report.verifyLimits) return [];
	const comparisons = report.rows.filter(row => row.comparison);
	if (comparisons.length === 1) return quotaComparison(report, comparisons[0]);
	const conflicts = comparisons.filter(row => row.comparison?.outcome === "conflict").length;
	const verified = comparisons.filter(row => row.comparison?.outcome === "agrees").length;
	return [
		...(comparisons.length
			? [`${verified} verified · ${conflicts} conflicts · ${comparisons.length - verified - conflicts} unverified`]
			: ["Comparison unverified"]),
		...quotaEndpoints(report),
	];
}

export function quotaEndpoints(report: TenantQuotaReport): string[] {
	return [
		`Usage endpoint · ${endpointStatus(report.usage)}`,
		...(report.limits ? [`Limits endpoint · ${endpointStatus(report.limits)}`] : []),
	];
}

export function quotaComparison(report: TenantQuotaReport, row: QuotaRow): string[] {
	const comparison = row.comparison;
	if (!comparison) return [];
	const outcome =
		comparison.outcome === "agrees"
			? "Comparison verified"
			: comparison.outcome === "conflict"
				? "Comparison unverified · endpoints disagree"
				: "Comparison unverified";
	const limits =
		row.category === "apis"
			? [comparison.usageApi, comparison.configuredApi].map(
					api =>
						api && `rate ${quotaValue(api.rate)} · burst ${quotaValue(api.burst)} · unit ${quotaValue(api.unit)}`,
				)
			: [comparison.usageMaximum, comparison.configuredMaximum].map(value => `maximum ${quotaMaximum(value)}`);
	return [
		outcome,
		...quotaEndpoints(report).map((line, index) => (limits[index] ? `${line} · ${limits[index]}` : line)),
	];
}

export function quotaRecovery(report: TenantQuotaReport): string | undefined {
	if (report.usage.failure === "connection unavailable") return "Connect or activate a tenant with /context.";
	if (report.usage.status === 401 || report.usage.status === 403)
		return "Check quota read access for the selected tenant.";
	if (report.usage.status !== 200) return "Retry /tenant-quotas to collect a fresh observation.";
}

export function quotaInventory(report: TenantQuotaReport): string[] {
	return formatInventory(report);
}

function csvCell(value: string | number | boolean | null | undefined): string {
	if (typeof value !== "string") return value === null ? "unknown" : value === undefined ? "" : String(value);
	const safe = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value;
	return `"${safe.replaceAll('"', '""')}"`;
}

export function serializeTenantQuotaReport(report: TenantQuotaReport, format: QuotaExportFormat): string {
	if (format === "json") return `${JSON.stringify({ version: 1, report }, null, 2)}\n`;
	const headers =
		"tenant,selected_namespace,observed_at,completeness,category,key,status,used,maximum,remaining,rate,burst,unit";
	const rows = report.rows.map(row =>
		[
			report.tenant,
			report.targetNamespace,
			report.observedAt,
			report.completeness,
			row.category,
			row.key,
			quotaStatus(row),
			row.used,
			row.maximum,
			quotaHeadroom(row),
			row.rate,
			row.burst,
			row.unit,
		]
			.map(csvCell)
			.join(","),
	);
	return [headers, ...rows, ""].join("\r\n");
}
