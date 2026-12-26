import {
	QUOTA_CATEGORIES,
	type QuotaCategory,
	type QuotaRow,
	quotaHeadroom,
	quotaMetadataText,
} from "@f5-sales-demo/xcsh-f5-core";
import { parse as parseYaml } from "yaml";
import type { ApiSpecIndex } from "../internal-urls/api-spec-types";
import type { ConsoleCatalogData } from "../internal-urls/console-catalog-types";
import { endpointStatus, formatInventory, type TenantQuotaReport } from "./tenant-quotas";

export const quotaCategoryLabel: Record<QuotaCategory, string> = {
	objects: "Object quotas",
	resources: "Resource quotas",
	apis: "API limits",
};

const quotaTypeLabel: Record<QuotaCategory, string> = {
	objects: "Object quota",
	resources: "Resource quota",
	apis: "API limit",
};

const pressureStatuses = ["Usage above zero limit", "Exhausted", "Tight"] as const;
export const quotaStatuses = [
	...pressureStatuses,
	"Conflict",
	"Unknown",
	"Available",
	"No quota allocated",
	"No finite cap",
	"Reported",
] as const;
export type QuotaStatus = (typeof quotaStatuses)[number];
export type QuotaSort = "Priority" | "Key" | "Used / rate" | "Limit / burst";
export type QuotaExportFormat = "csv" | "json";

function remainingCapacity(row: QuotaRow): number {
	return row.maximum == null || row.maximum < 0 || row.used == null ? Infinity : Math.max(0, row.maximum - row.used);
}

export function quotaStatus(row: QuotaRow): QuotaStatus {
	if (row.comparison?.outcome === "conflict") return "Conflict";
	if (row.category === "apis")
		return row.rate == null || row.burst == null || row.unit == null ? "Unknown" : "Reported";
	if (row.maximum === -1) return "No finite cap";
	if (row.used == null || row.maximum == null) return "Unknown";
	if (row.maximum === 0) return row.used === 0 ? "No quota allocated" : "Usage above zero limit";
	if (row.used === 0) return "Available";
	const remaining = remainingCapacity(row);
	if (remaining === 0) return "Exhausted";
	if (row.category === "objects") {
		return remaining <= Math.floor(row.maximum / 10) || (remaining <= 2 && row.used >= row.maximum / 2)
			? "Tight"
			: "Available";
	}
	// The decimal boundary can round down by one step after division (e.g. 0.99 / 1.1).
	return row.used / row.maximum >= 0.9 - Number.EPSILON / 2 ? "Tight" : "Available";
}

const utilizationFormat = new Intl.NumberFormat("en", { style: "percent", maximumSignificantDigits: 4 });

export function quotaTightDetails(row: QuotaRow, includeRemaining = true): string[] {
	if (row.used == null || row.maximum == null || quotaStatus(row) !== "Tight") return [];
	const utilization = utilizationFormat.format(row.used / row.maximum);
	const remaining = remainingCapacity(row);
	return [
		`${utilization === "100%" ? ">99.99%" : utilization} used`,
		...(includeRemaining
			? [`${row.category === "resources" ? Number(remaining.toPrecision(4)) : remaining} remaining`]
			: []),
	];
}

let catalogMetadata:
	| { names: ReadonlyMap<string, string | null>; domains: ReadonlyMap<string, string | null> }
	| undefined;

function quotaCatalogMetadata() {
	if (!catalogMetadata) {
		const { CONSOLE_CATALOG_DATA } = require("../internal-urls/console-catalog.generated") as {
			CONSOLE_CATALOG_DATA: ConsoleCatalogData;
		};
		const names = new Map<string, string | null>();
		const domains = new Map<string, string | null>();
		for (const source of Object.values(CONSOLE_CATALOG_DATA.resources)) {
			const resource = parseYaml(source) as {
				label?: string;
				api?: { kind?: string };
				console?: { workspace_label?: string };
			};
			const kind = resource.api?.kind;
			if (!kind) continue;
			const label = quotaMetadataText(resource.label);
			names.set(kind, names.has(kind) ? null : (label ?? null));
			const domain = resource.console?.workspace_label;
			if (domain) {
				const previous = domains.get(kind);
				domains.set(kind, previous === undefined || previous === domain ? domain : null);
			}
		}
		catalogMetadata = { names, domains };
	}
	return catalogMetadata;
}

const missingDescription = "Description unavailable";

type QuotaShortNameSource = NonNullable<QuotaRow["displayNameSource"]> | "captured" | "catalog" | "derived";

export function quotaCounterMetadata(row: QuotaRow): {
	shortName: string;
	shortNameSource: QuotaShortNameSource;
	description: string;
} {
	const description = quotaMetadataText(row.description) ?? missingDescription;
	const displayName = quotaMetadataText(row.displayName);
	if (displayName)
		return { shortName: displayName, shortNameSource: row.displayNameSource ?? "captured", description };
	const label = row.category === "objects" ? quotaCatalogMetadata().names.get(row.key) : undefined;
	if (label) return { shortName: label, shortNameSource: "catalog", description };
	const words = row.key
		.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[^A-Za-z0-9]+/g, " ")
		.trim();
	const shortName = words ? words.charAt(0).toUpperCase() + words.slice(1) : "Quota counter";
	return { shortName, shortNameSource: "derived", description };
}

export function quotaRowContext(row: QuotaRow, includeType = true): string | undefined {
	return quotaCatalogMetadata().domains.get(row.key) ?? (includeType ? quotaTypeLabel[row.category] : undefined);
}

let criticalResources: ReadonlySet<string> | undefined;

function priorityGroup(row: QuotaRow, status: QuotaStatus): number {
	if (status !== "Usage above zero limit" && status !== "Exhausted" && status !== "Tight") return 2;
	if (!criticalResources) {
		// The bundled API spec is large. Defer loading it until there is pressure to rank.
		const { API_SPEC_INDEX } = require("../internal-urls/api-spec-index.generated") as {
			API_SPEC_INDEX: ApiSpecIndex;
		};
		criticalResources = new Set(API_SPEC_INDEX.criticalResources);
	}
	return criticalResources.has(row.key) ? 0 : 1;
}

export function sortQuotaRows(rows: QuotaRow[], sort: QuotaSort): QuotaRow[] {
	const compareKey = (a: QuotaRow, b: QuotaRow) => a.key.localeCompare(b.key);
	if (sort === "Key") return rows.toSorted(compareKey);
	if (sort === "Priority") {
		return rows
			.map(row => {
				const status = quotaStatus(row);
				return { row, group: priorityGroup(row, status), severity: quotaStatuses.indexOf(status) };
			})
			.sort(
				(a, b) =>
					a.group - b.group ||
					a.severity - b.severity ||
					remainingCapacity(a.row) - remainingCapacity(b.row) ||
					compareKey(a.row, b.row),
			)
			.map(({ row }) => row);
	}
	const numeric = (row: QuotaRow) =>
		(sort === "Used / rate"
			? row.category === "apis"
				? row.rate
				: row.used
			: row.category === "apis"
				? row.burst
				: row.maximum) ?? Number.NEGATIVE_INFINITY;
	return rows.toSorted((a, b) => numeric(b) - numeric(a) || compareKey(a, b));
}

export function quotaPressureGroups(rows: QuotaRow[]) {
	const groups = Map.groupBy(sortQuotaRows(rows, "Priority"), row => priorityGroup(row, quotaStatus(row)));
	return [
		{ title: "Critical quota pressure", rows: groups.get(0) ?? [] },
		{ title: "Other quota pressure", rows: groups.get(1) ?? [] },
	].filter(group => group.rows.length);
}

export function quotaPressureSummary(rows: QuotaRow[], compact = false): string {
	const counts = new Map<QuotaStatus, number>();
	for (const row of rows) {
		const status = quotaStatus(row);
		counts.set(status, (counts.get(status) ?? 0) + 1);
	}
	const [aboveZero, exhausted, tight] = pressureStatuses.map(status => counts.get(status) ?? 0);
	if (!aboveZero && !exhausted && !tight) return "No pressure observed";
	return [
		...(aboveZero ? [`${aboveZero} above zero limit`] : []),
		...(!compact || exhausted ? [`${exhausted} exhausted`] : []),
		...(!compact || tight ? [`${tight} tight`] : []),
	].join(" · ");
}

export function quotaUnusedSummary(rows: QuotaRow[]): string | undefined {
	const unused = rows.filter(row => row.used === 0 && quotaStatus(row) === "Available").length;
	if (unused) return `Unused allocations · ${unused}`;
}

export function quotaReportFromToolResult(result: {
	toolName: string;
	isError?: boolean;
	details?: unknown;
}): TenantQuotaReport | undefined {
	if (result.toolName !== "xcsh_quotas" || result.isError) return;
	const report = result.details as Partial<TenantQuotaReport> | undefined;
	if (
		report &&
		typeof report.tenant === "string" &&
		typeof report.observedAt === "string" &&
		typeof report.completeness === "string" &&
		report.usage &&
		Array.isArray(report.rows)
	)
		return report as TenantQuotaReport;
}

export function quotaCategories(report: TenantQuotaReport): readonly QuotaCategory[] {
	if (report.category) return [report.category];
	if (!report.requests || report.requests.some(section => !section.selection.category)) return QUOTA_CATEGORIES;
	return [...new Set(report.requests.map(section => section.selection.category!))];
}

export function quotaReportScope(report: TenantQuotaReport): string[] {
	return [
		`Tenant ${report.tenant} · tenant-wide`,
		...(report.targetNamespace ? [`Selected namespace ${report.targetNamespace}`] : []),
		`Observed ${report.observedAt}`,
	];
}

function capacityDecision(row: QuotaRow | undefined, requested: number) {
	const available = quotaHeadroom(row);
	return {
		verdict: available === undefined ? "Capacity unknown" : available >= requested ? "Fits" : "Insufficient capacity",
		available,
		shortfall: available === undefined ? undefined : Math.max(0, requested - available),
	};
}

function capacityFigures(requested: number, decision: ReturnType<typeof capacityDecision>): string {
	const { available, shortfall } = decision;
	return `Requested ${requested} · Available ${available ?? "unknown"}${shortfall === undefined ? "" : ` · Shortfall ${shortfall}`}`;
}

export function quotaDecision(report: TenantQuotaReport, key?: string): string[] {
	if (report.requests)
		return report.requests.flatMap(section => {
			if (key !== undefined && key !== section.selection.key) return [];
			return quotaDecision(section.report).map(line => `${quotaRequestLabel(section.report)} · ${line}`);
		});
	if (report.checks) {
		const rows = new Map(report.rows.map(row => [row.key, row]));
		const decisions = report.checks.map(check => ({
			...check,
			...capacityDecision(rows.get(check.key), check.count),
		}));
		const verdict = decisions.some(decision => decision.verdict === "Insufficient capacity")
			? "Insufficient capacity"
			: decisions.some(decision => decision.verdict === "Capacity unknown")
				? "Capacity unknown"
				: "All requests fit";
		const relevant = key === undefined ? decisions : decisions.filter(decision => decision.key === key);
		return [
			...(key === undefined ? [verdict] : []),
			...relevant.map(
				decision => `${decision.key} · ${decision.verdict} · ${capacityFigures(decision.count, decision)}`,
			),
		];
	}
	if (report.count === undefined) return [];
	const decision = capacityDecision(report.rows[0], report.count);
	return [decision.verdict, capacityFigures(report.count, decision)];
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
			["Used", row.used == null ? "unavailable" : String(row.used)],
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
	if (report.usage.status !== 200) return "Retry /quotas to collect a fresh observation.";
}

export function quotaInventory(report: TenantQuotaReport): string[] {
	return formatInventory(report);
}

function formatRow(row: QuotaRow, includeKey = true): string {
	const fields =
		row.category === "apis"
			? [
					`rate ${quotaValue(row.rate)} ${row.unit ?? "(unit unknown)"}`,
					`burst ${quotaValue(row.burst)}`,
					`used ${row.used ?? "unavailable"}`,
				]
			: quotaRowFields(row).map(([label, value]) => `${label.toLowerCase()} ${value}`);
	const { shortName, shortNameSource, description } = quotaCounterMetadata(row);
	return [
		includeKey ? row.key : "",
		...fields,
		quotaStatus(row),
		...quotaTightDetails(row, row.category !== "objects"),
		quotaRowContext(row),
		`Name ${shortName}${shortNameSource === "derived" ? " (derived)" : ""}`,
		description === missingDescription ? description : `Description: ${description}`,
	]
		.filter(Boolean)
		.join(" · ");
}

function quotaRequestLabel(report: TenantQuotaReport): string {
	return report.key ?? (report.category ? quotaCategoryLabel[report.category] : "All quota categories");
}

export function quotaRequestSummary(section: NonNullable<TenantQuotaReport["requests"]>[number]): string[] {
	const { report, ambiguity } = section;
	if (ambiguity) return [quotaRequestLabel(report), ambiguity, ...quotaEndpoints(report)];
	if (report.key) {
		const title = [
			quotaRequestLabel(report),
			...(report.count === undefined ? [] : ["capacity"]),
			...(report.verifyLimits ? ["configured limit comparison"] : []),
			...(report.inventory ? ["namespace inventory"] : []),
		].join(" · ");
		const inventoryOnly = report.inventory && report.count === undefined && !report.verifyLimits;
		return [
			title,
			...quotaDecision(report),
			...(inventoryOnly
				? []
				: report.rows.length
					? report.rows.map(row => formatRow(row, false))
					: ["Quota counter unavailable"]),
			...(report.verifyLimits ? quotaComparisonSummary(report) : quotaEndpoints(report)),
			...quotaInventory(report),
		];
	}
	return [
		quotaRequestLabel(report),
		...formatTenantQuotaSummary(report).split("\n").slice(quotaReportScope(report).length),
	];
}

export function formatTenantQuotaSummary(report: TenantQuotaReport): string {
	const lines = [...quotaReportScope(report), report.completeness];
	if (report.requests) return [...lines, ...report.requests.flatMap(quotaRequestSummary)].join("\n");
	const comparison = quotaComparisonSummary(report);
	if (report.checks) {
		lines.push(`Usage endpoint · ${endpointStatus(report.usage)}`, ...quotaDecision(report));
		for (const row of report.rows) lines.push(formatRow(row));
		lines.push(...comparison);
	} else if (report.key) {
		const row = report.rows[0];
		const [verdict] = quotaDecision(report);
		if (verdict) lines.push(`${verdict} · requested ${report.count}`);
		const unavailable = report.usage.status === 200 ? "quota counter unavailable" : "quota counter could not be read";
		lines.push(row ? formatRow(row) : `${report.key} · ${unavailable}`, ...comparison);
	} else {
		const categories = quotaCategories(report);
		lines.push(
			report.usage.status !== 200
				? `Usage endpoint · ${endpointStatus(report.usage)}`
				: categories
						.map(category => {
							const total = report.rows.filter(row => row.category === category).length;
							const singular = { objects: "object", resources: "resource", apis: "API limit" }[category];
							const label = total === 1 ? singular : `${singular}s`;
							return report.missingCategories?.includes(category) ? `${label} unavailable` : `${total} ${label}`;
						})
						.join(" · "),
			quotaPressureSummary(report.rows),
		);
		for (const group of quotaPressureGroups(report.rows))
			lines.push(group.title, ...group.rows.map(row => formatRow(row)));
		const neutral = Map.groupBy(report.rows, quotaStatus);
		for (const status of ["No quota allocated", "Conflict", "Unknown"] as const) {
			const rows = neutral.get(status);
			if (rows?.length)
				lines.push(`${status} · ${rows.length}`, ...sortQuotaRows(rows, "Key").map(row => formatRow(row)));
		}
		for (const status of ["Available", "No finite cap"] as const) {
			const count = neutral.get(status)?.length;
			if (count) lines.push(`${status} · ${count}`);
		}
		const unused = quotaUnusedSummary(report.rows);
		if (unused) lines.push(unused);
		lines.push(...comparison);
	}
	lines.push(...quotaInventory(report));
	return lines.join("\n");
}

function csvCell(value: string | number | boolean | null | undefined): string {
	if (typeof value !== "string") return value === null ? "unknown" : value === undefined ? "" : String(value);
	const safe = /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value;
	return `"${safe.replaceAll('"', '""')}"`;
}

export function serializeTenantQuotaReport(report: TenantQuotaReport, format: QuotaExportFormat): string {
	if (format === "json") {
		const rows = report.rows.map(row => {
			const { shortName, shortNameSource } = quotaCounterMetadata(row);
			return { ...row, shortName, shortNameSource };
		});
		return `${JSON.stringify({ version: 1, report: { ...report, rows } }, null, 2)}\n`;
	}
	if (report.requests) return serializeCompoundQuotaCsv(report.requests);
	const headers =
		"tenant,selected_namespace,observed_at,completeness,category,key,status,used,maximum,remaining,rate,burst,unit";
	const checks = report.checks && new Map(report.checks.map(check => [check.key, check.count]));
	const capturedRows = sortQuotaRows(report.rows, "Priority");
	const exportRows: QuotaRow[] = checks
		? [...checks.keys()].map(key => capturedRows.find(row => row.key === key) ?? { key, category: "objects" })
		: capturedRows;
	const rows = exportRows.map(row => {
		const requested = checks?.get(row.key);
		const decision = requested === undefined ? undefined : capacityDecision(row, requested);
		const { shortName, shortNameSource, description } = quotaCounterMetadata(row);
		return [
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
			...(decision ? [requested, decision.verdict, decision.shortfall ?? null] : []),
			shortName,
			shortNameSource,
			description,
		]
			.map(csvCell)
			.join(",");
	});
	const figures = checks ? `${headers},requested,capacity_verdict,shortfall` : headers;
	return [`${figures},short_name,short_name_source,description`, ...rows, ""].join("\r\n");
}

function serializeCompoundQuotaCsv(requests: NonNullable<TenantQuotaReport["requests"]>): string {
	const header = [
		"request",
		"tenant",
		"selected_namespace",
		"observed_at",
		"completeness",
		"category",
		"key",
		"status",
		"used",
		"maximum",
		"remaining",
		"rate",
		"burst",
		"unit",
		"requested",
		"capacity_verdict",
		"shortfall",
		"usage_endpoint",
		"limits_endpoint",
		"comparison",
		"usage_maximum",
		"configured_maximum",
		"usage_rate",
		"usage_burst",
		"usage_unit",
		"configured_rate",
		"configured_burst",
		"configured_unit",
		"inventory_namespace",
		"inventory_status",
		"inventory_visible",
		"inventory_more",
		"clarification",
	];
	const lines = requests.flatMap(({ report, ambiguity }, index) => {
		const rows: readonly (QuotaRow | undefined)[] = report.rows.length ? report.rows : [undefined];
		return rows.map(row => {
			const decision = report.count === undefined ? undefined : capacityDecision(row, report.count);
			const comparison = row?.comparison;
			return [
				index + 1,
				report.tenant,
				report.targetNamespace,
				report.observedAt,
				report.completeness,
				row?.category ?? report.category,
				row?.key ?? report.key,
				row ? quotaStatus(row) : "Unavailable",
				row?.used,
				row?.maximum,
				quotaHeadroom(row),
				row?.rate,
				row?.burst,
				row?.unit,
				report.count,
				decision?.verdict,
				decision?.shortfall,
				endpointStatus(report.usage),
				report.limits && endpointStatus(report.limits),
				comparison?.outcome,
				comparison?.usageMaximum,
				comparison?.configuredMaximum,
				comparison?.usageApi?.rate,
				comparison?.usageApi?.burst,
				comparison?.usageApi?.unit,
				comparison?.configuredApi?.rate,
				comparison?.configuredApi?.burst,
				comparison?.configuredApi?.unit,
				report.inventory?.namespace,
				report.inventory?.status,
				report.inventory?.count,
				report.inventory?.more,
				ambiguity,
			]
				.map(csvCell)
				.join(",");
		});
	});
	return [header.join(","), ...lines, ""].join("\r\n");
}
