import { apiFields } from "../tools/xcsh-api-presentation";
import { type InventorySubject, inventoryTenantMatches } from "./console-inventory";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDocumentText,
	joinInventorySections as join,
	inventoryDocumentTable as table,
	type InventoryValueRows as ValueRows,
	inventoryValuesTable as valuesTable,
} from "./inventory-resource-document";
import { isNamespaceName } from "./xcsh-namespace";

type Fields = Record<string, unknown>;
export type CheckSettings = { label: string; fields: ValueRows };
type SiteCheck = { name: string; result?: string; reason?: string; updatedAt: number };
export type SiteHealthReport = {
	site?: string;
	stale: boolean;
	checks: SiteCheck[];
	checksPartial: boolean;
};
export const siteReportLimit = 200;

export const objectList = (value: unknown): Fields[] =>
	Array.isArray(value) ? value.map(apiFields).filter((item): item is Fields => Boolean(item)) : [];

export function healthCheckReference(ref: Fields | undefined, scope: InventorySubject): string | undefined {
	const namespace = ref?.namespace || scope.namespace;
	if (
		!isInventoryObjectName(ref?.name) ||
		typeof namespace !== "string" ||
		!isNamespaceName(namespace) ||
		!inventoryTenantMatches(scope, ref?.tenant || undefined)
	)
		return;
	return namespace === scope.namespace ? ref.name : `${namespace}/${ref.name}`;
}

function failureDetails(check: Fields, text: InventoryDocumentText) {
	const describe = (value: unknown) =>
		typeof value === "string" && /^health_check_time(?:d)?_out$/i.test(value.trim())
			? "Health check timed out"
			: text(value);
	const reason = describe(check.health_status_failure_reason);
	const detail = describe(check.health_status_failure_details);
	if (detail && reason?.toLowerCase() === detail.toLowerCase()) return detail;
	return [detail, reason].filter(Boolean).join(" · ") || undefined;
}

export function siteHealthResult(value: string | undefined) {
	if (value === "Healthy" || value === "Up") return "Passing";
	if (value === "Unhealthy" || value === "Down") return "Failing";
	return value;
}

export function reportedHealthText(value: unknown, text: InventoryDocumentText) {
	switch (value) {
		case "HEALTHY":
			return "Healthy";
		case "UNHEALTHY":
			return "Unhealthy";
		case "HEALTH_UP":
			return "Up";
		case "HEALTH_DOWN":
			return "Down";
		default:
			return text(value);
	}
}

export function readReportedSiteChecks(
	version: Fields,
	scope: InventorySubject,
	text: InventoryDocumentText,
	accept?: (ref: Fields) => boolean,
) {
	const returned = objectList(version.health_check_details);
	const checks = returned.slice(0, 25).flatMap(check => {
		const ref = apiFields(check.health_check);
		const name = healthCheckReference(ref, scope);
		if (!name || (accept && (!ref || !accept(ref)))) return [];
		const result = siteHealthResult(reportedHealthText(check.health_status, text));
		const updatedAt =
			typeof check.health_status_update_time === "string" ? Date.parse(check.health_status_update_time) : NaN;
		return [
			{
				name,
				result,
				reason: result === "Passing" ? undefined : failureDetails(check, text),
				updatedAt,
			},
		];
	});
	return { checks, checksPartial: returned.length > 25 };
}

export function healthChecksBySite(
	rows: readonly SiteHealthReport[],
	configured: ReadonlySet<string>,
	text: InventoryDocumentText,
	limited: boolean,
	settings?: ReadonlyMap<string, CheckSettings | undefined>,
) {
	const sites = new Map<string, SiteHealthReport[]>();
	const checks = new Set(configured);
	for (const row of rows) {
		if (!row.site) continue;
		for (const check of row.checks) checks.add(check.name);
		const site = row.site;
		const existing = sites.get(site);
		if (existing) existing.push(row);
		else sites.set(site, [row]);
	}
	if (!checks.size || !sites.size) return;

	let listsSites = false;
	const countsByCheck = new Map<string, Record<string, number>>();
	const failureReasonsByCheck = new Map<string, string[]>();
	const sections = [...checks].sort().map(name => {
		const groups = new Map<string, { label: string; reason: string; sites: string[] }>();
		for (const [site, reports] of sites) {
			const fresh = reports.filter(report => !report.stale);
			const relevant = (fresh.length ? fresh : reports).flatMap(report =>
				report.checks.filter(check => check.name === name),
			);
			const results = [...new Set(relevant.flatMap(check => check.result ?? []))].sort();
			const reasons = [...new Set(relevant.flatMap(check => check.reason ?? []))].sort();
			let label = results[0] ?? (fresh.some(report => report.checksPartial) ? "Result unavailable" : "No result");
			if (results.length > 1) label = `Conflicting results · ${results.join(" / ")}`;
			if (!fresh.length) {
				if (results.length) reasons.unshift(`Last reported ${results.join(" / ")}`);
				label = "Stale";
			}
			const reason = reasons.join(" · ");
			const key = JSON.stringify([label, reason]);
			const group = groups.get(key) ?? { label, reason, sites: [] };
			group.sites.push(site);
			groups.set(key, group);
		}

		const ordered = [...groups.values()].sort(
			(a, b) =>
				Number(a.label === "Passing") - Number(b.label === "Passing") ||
				a.label.localeCompare(b.label) ||
				a.reason.localeCompare(b.reason),
		);
		const showReason = (group: (typeof ordered)[number]) => (group.label === "Failing" ? "" : group.reason);
		const hasReason = ordered.some(showReason);
		const uniform = ordered.length === 1 && !limited && rows.every(row => row.site);
		const useSharedSites = uniform && checks.size > 1;
		listsSites ||= !useSharedSites;
		const counts = new Map<string, number>();
		for (const group of ordered) {
			const label = group.label.startsWith("Conflicting results")
				? "conflicting"
				: group.label === "No result"
					? "without results"
					: group.label.toLowerCase();
			counts.set(label, (counts.get(label) ?? 0) + group.sites.length);
		}
		countsByCheck.set(name, Object.fromEntries(counts));
		failureReasonsByCheck.set(name, [
			...new Set(ordered.flatMap(group => (group.label === "Failing" && group.reason ? [group.reason] : []))),
		]);
		const countInRow = uniform && Boolean(settings);
		const summary = countInRow ? "" : [...counts].map(([label, count]) => `${count} ${label}`).join(" · ");
		return join([
			settings ? `##### ${settings.get(name)?.label ?? text(name)}` : "",
			valuesTable(settings?.get(name)?.fields ?? []),
			summary,
			table(
				undefined,
				ordered.map(group => {
					const sites = useSharedSites ? "All reporting sites" : group.sites.sort().join(", ");
					return [
						countInRow ? `${group.label} (${group.sites.length})` : group.label,
						group.label === "Failing" && group.reason ? `**${group.reason}** · ${sites}` : sites,
						...(hasReason ? [showReason(group)] : []),
					];
				}),
			),
		]);
	});
	return {
		markdown: join([settings ? "#### Health checks by site" : "### Health checks by site", ...sections]),
		listsSites,
		countsByCheck,
		failureReasonsByCheck,
		reportingSites: sites.size,
		partial: limited || rows.some(row => !row.site || row.checksPartial),
	};
}
