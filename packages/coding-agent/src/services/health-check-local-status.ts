import { apiFields } from "../tools/xcsh-api-presentation";
import {
	checkInventoryResponse,
	type InventorySubject,
	inventoryTenantMatches,
	scopedInventoryItem,
} from "./console-inventory";
import { siteReportLimit } from "./health-check-site-reports";
import { isInventoryObjectName } from "./http-load-balancer-inventory";
import {
	type InventoryDocumentText,
	inventoryDocumentTable,
	joinInventorySections,
} from "./inventory-resource-document";
import type { XCSHApiClient } from "./xcsh-api-client";

type Client = Pick<XCSHApiClient, "readLocalStatusSites" | "readHealthCheckStatusAtSite">;

async function healthCheckSites(client: Client, scope: InventorySubject, signal: AbortSignal) {
	const response = await client.readLocalStatusSites(signal);
	signal.throwIfAborted();
	checkInventoryResponse(response.status);
	const body = apiFields(response.body);
	if (
		response.invalidBody ||
		!body ||
		!inventoryTenantMatches(scope, body.tenant) ||
		(body.items !== null && !Array.isArray(body.items))
	)
		throw new Error("XC returned an invalid site collection.");
	return new Map(
		(body.items ?? []).flatMap((item: unknown) => {
			const fields = apiFields(item);
			const metadata = apiFields(fields?.metadata);
			const type = apiFields(fields?.get_spec)?.site_type;
			if ((fields?.namespace ?? metadata?.namespace) !== "system") return [];
			if (type !== "REGIONAL_EDGE" && type !== "CUSTOMER_EDGE") return [];
			if (type === "REGIONAL_EDGE" && (fields?.tenant ?? metadata?.tenant) !== "ves-io") return [];
			// Regional Edges in the system catalog are owned by the XC platform.
			const site = scopedInventoryItem(
				item,
				type === "REGIONAL_EDGE" ? { namespace: "system", tenant: "ves-io" } : { ...scope, namespace: "system" },
			);
			return site?.namespace === "system" && isInventoryObjectName(site.name) ? [[site.name, type] as const] : [];
		}),
	);
}

export async function readHealthCheckLocalStatus(
	client: Client,
	name: string,
	site: string,
	scope: InventorySubject & { namespace: string },
	text: InventoryDocumentText,
	checkCurrent: () => void,
	signal: AbortSignal,
): Promise<string> {
	const heading = `### Local Status · ${text(site) ?? "Site"}`;
	const sites = await healthCheckSites(client, scope, signal);
	checkCurrent();
	signal.throwIfAborted();
	const type = sites.get(site);
	if (!type) return joinInventorySections([heading, "XC could not verify this site in the active context."]);
	const response = await client.readHealthCheckStatusAtSite(scope.namespace, name, site, type, signal);
	checkCurrent();
	signal.throwIfAborted();
	const conditions = projectLocalStatus(response, text);
	if (!conditions) return joinInventorySections([heading, "XC could not read Local Status at this site."]);
	const { groups, latest } = conditions;
	return joinInventorySections([
		heading,
		groups.length
			? inventoryDocumentTable(
					["Condition", "Result", "Reports"],
					groups.sort(compareConditions).map(group => [group.type, group.result, String(group.count)]),
				)
			: "XC returned no conditions for this site.",
		latest ? `Latest update · ${new Date(latest).toISOString()}` : "",
	]);
}

type Condition = { type: string; result: string };
const conditionKey = ({ type, result }: Condition) => JSON.stringify([type, result]);
const compareConditions = (a: Condition, b: Condition) =>
	a.type.localeCompare(b.type) || a.result.localeCompare(b.result);

function projectLocalStatus(
	response: Awaited<ReturnType<Client["readHealthCheckStatusAtSite"]>>,
	text: InventoryDocumentText,
) {
	const body = apiFields(response.body);
	const code = apiFields(body?.error)?.code;
	if (
		response.status !== 200 ||
		response.invalidBody ||
		(code && code !== "EOK") ||
		!body ||
		!Array.isArray(body.conditions)
	)
		return;
	const groups = new Map<string, { type: string; result: string; count: number }>();
	let latest = 0;
	for (const value of body.conditions) {
		const condition = apiFields(value);
		const type = text(condition?.type);
		const status = text(condition?.status);
		const reason = text(condition?.reason);
		if (!type || !status) continue;
		const result = reason && reason.toLowerCase() !== status.toLowerCase() ? `${status} · ${reason}` : status;
		const key = conditionKey({ type, result });
		const group = groups.get(key) ?? { type, result, count: 0 };
		group.count++;
		groups.set(key, group);
		const at = typeof condition?.last_update_time === "string" ? Date.parse(condition.last_update_time) : NaN;
		if (at > latest) latest = at;
	}
	return { groups: [...groups.values()], latest };
}

type SiteCondition = Condition & { reports: Map<string, number> };

function renderLocalStatusBySite(conditions: readonly SiteCondition[], siteUpdates: ReadonlyMap<string, number>) {
	const varying = conditions.filter(
		({ reports }) => reports.size !== siteUpdates.size || new Set(reports.values()).size > 1,
	);
	const varyingUpdates = new Set(siteUpdates.values()).size > 1;
	if (!varying.length && !varyingUpdates) return "";

	const shortLabels = varying.map(({ result }) => result.split(" · ", 1)[0]!);
	const labels = varying.map(({ type, result }, index) => {
		const short = shortLabels[index]!;
		return shortLabels.indexOf(short) === shortLabels.lastIndexOf(short) ? short : type + " · " + result;
	});
	const groups = new Map<string, { sites: string[]; fields: (string | undefined)[] }>();
	for (const [site, update] of [...siteUpdates].sort(([a], [b]) => a.localeCompare(b))) {
		const fields: (string | undefined)[] = varying.map(({ reports }) => String(reports.get(site) ?? 0));
		if (varyingUpdates) fields.push(update ? new Date(update).toISOString() : undefined);
		const key = JSON.stringify(fields);
		const group = groups.get(key) ?? { sites: [], fields };
		group.sites.push(site);
		groups.set(key, group);
	}
	return joinInventorySections([
		"### Local Status by site",
		inventoryDocumentTable(
			["Sites", ...labels, ...(varyingUpdates ? ["Latest update"] : [])],
			[...groups.values()].map(({ sites, fields }) => [sites.join(", "), ...fields]),
		),
	]);
}

export async function readReportingSiteLocalStatus(
	client: Client,
	name: string,
	reportingSites: readonly string[],
	scope: InventorySubject & { namespace: string },
	text: InventoryDocumentText,
	checkCurrent: () => void,
	signal: AbortSignal,
) {
	if (!reportingSites.length) return { overview: "", details: "", coverage: undefined };
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
	const available = () => {
		checkCurrent();
		signal.throwIfAborted();
	};
	available();
	const catalog = await healthCheckSites(client, scope, deadline).catch(() => undefined);
	available();
	const targets = reportingSites
		.flatMap(site => {
			const type = catalog?.get(site);
			return type ? [{ site, type }] : [];
		})
		.slice(0, siteReportLimit);
	const groups = new Map<string, SiteCondition>();
	const siteUpdates = new Map<string, number>();
	for (let offset = 0; offset < targets.length && !deadline.aborted; offset += 12) {
		const batch = targets.slice(offset, offset + 12);
		const outcomes = await Promise.allSettled(
			batch.map(({ site, type }) => client.readHealthCheckStatusAtSite(scope.namespace, name, site, type, deadline)),
		);
		available();
		for (const [index, outcome] of outcomes.entries()) {
			const result = outcome.status === "fulfilled" ? projectLocalStatus(outcome.value, text) : undefined;
			if (!result) continue;
			const { site } = batch[index]!;
			siteUpdates.set(site, result.latest);
			for (const { type, result: status, count } of result.groups) {
				const key = conditionKey({ type, result: status });
				const group = groups.get(key) ?? { type, result: status, reports: new Map<string, number>() };
				group.reports.set(site, count);
				groups.set(key, group);
			}
		}
	}
	const checked = siteUpdates.size;
	const unavailable = reportingSites.filter(site => !siteUpdates.has(site)).sort();
	if (!groups.size && !unavailable.length) return { overview: "", details: "", coverage: undefined };
	const conditions = [...groups.values()].sort(compareConditions);
	const latest = Math.max(0, ...siteUpdates.values());
	return {
		overview: joinInventorySections([
			"### Local Status",
			unavailable.length ? "Checked " + checked + " of " + reportingSites.length + " reporting sites" : "",
			checked && unavailable.length ? "Unavailable at " + unavailable.join(", ") : "",
			conditions.length
				? inventoryDocumentTable(
						["Condition", "Result", "Sites", "Reports/site"],
						conditions.map(({ type, result, reports }) => {
							const sites =
								reports.size === checked || reports.size > 5
									? String(reports.size)
									: [...reports.keys()].sort().join(", ");
							const min = Math.min(...reports.values());
							const max = Math.max(...reports.values());
							return [type, result, sites, min === max ? String(min) : min + "–" + max];
						}),
					)
				: "",
			latest ? "Latest update · " + new Date(latest).toISOString() : "",
		]),
		details: renderLocalStatusBySite(conditions, siteUpdates),
		coverage: {
			reportingSites: reportingSites.length,
			checkedSites: checked,
			unavailableSites: unavailable.length,
			conditionSiteCounts: conditions.map(({ type, result, reports }) => ({
				condition: type,
				result,
				sites: reports.size,
			})),
		},
	};
}
