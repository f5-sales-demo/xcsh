import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { type InventorySubject, namedInventoryItem } from "./console-inventory";
import {
	type HealthCheckAnalysisEvidence,
	prepareHealthCheckAnalysis,
	renderHealthCheckAnalysis,
} from "./health-check-analysis";
import {
	ENDPOINT_HEALTH_CHECK_ROUTE,
	HEALTH_CHECK_COLLECTION_PATH,
	HEALTH_CHECK_DEFAULT_ROUTE,
	healthCheckAdditionalProbeFields,
	healthCheckObjectRoutes,
	healthCheckProbeFields,
	healthCheckSettings,
	healthCheckThresholds,
} from "./health-check-inventory";
import { readHealthCheckSiteSummary } from "./health-check-inventory-status";
import { readHealthCheckLocalStatus, readReportingSiteLocalStatus } from "./health-check-local-status";
import { readHealthCheckUsage } from "./health-check-usage";
import type { AnalyzeInventory } from "./inventory-analysis";
import { renderInventoryDependencies } from "./inventory-dependency-presentation";
import { readInventoryDependencyChain } from "./inventory-resource-dependencies";
import { inventoryResourceDocument, inventoryValuesTable, joinInventorySections } from "./inventory-resource-document";
import { readOriginPoolChildren } from "./origin-pool-children";
import { ORIGIN_POOL_COLLECTION_PATH } from "./origin-pool-inventory";
import { isWaapProfilePath, OPENAPI_FILES_PATH } from "./waap-inventory-fields";
import { readWaapResourceDocument } from "./waap-resource-read";
import type { XCSHApiClient } from "./xcsh-api-client";

export function hasInventoryResourceReader(path: string | undefined): boolean {
	return (
		path === ORIGIN_POOL_COLLECTION_PATH ||
		path === HEALTH_CHECK_COLLECTION_PATH ||
		path === OPENAPI_FILES_PATH ||
		isWaapProfilePath(path)
	);
}

export async function readInventoryResourceDocument(
	client: XCSHApiClient,
	route: ConsoleInventoryRoute,
	name: string,
	scope: InventorySubject & { namespace: string },
	row: ReadonlyMap<string, string | null>,
	checkCurrent: () => void,
	signal: AbortSignal,
	{
		console,
		site,
		siteSummary = false,
		analyze,
		title = scope.namespace + "/" + name,
	}: {
		console?: ConsoleContext;
		site?: string;
		title?: string;
		siteSummary?: boolean;
		analyze?: AnalyzeInventory;
	} = {},
): Promise<InventoryResourceDocument | undefined> {
	if (
		route.reader?.kind === "openapi-files" ||
		(route.reader?.kind === "collection" && isWaapProfilePath(route.reader.path))
	)
		return readWaapResourceDocument(client, route, name, scope, checkCurrent, signal, console);
	if (route.reader?.kind !== "collection") return;
	const { path } = route.reader;
	if (path === ORIGIN_POOL_COLLECTION_PATH)
		return readOriginPoolChildren(
			client,
			name,
			scope.namespace,
			scope,
			checkCurrent,
			signal,
			row.get("port") ?? undefined,
			console,
			analyze,
		);
	if (path !== HEALTH_CHECK_COLLECTION_PATH) return;
	const { text, link, consoleLinks } = inventoryResourceDocument(scope.secrets ?? [], console);
	const heading = `## ${text(title)}`;
	const objectPath = `${path.replace("{namespace}", scope.namespace)}/${name}`;
	checkCurrent();
	signal.throwIfAborted();
	const response = await client.readGuidanceObject(objectPath, signal);
	checkCurrent();
	signal.throwIfAborted();
	const check = namedInventoryItem(response, scope, name);
	if (!check) return { markdown: joinInventorySections([heading, "XC could not find this health check."]) };
	const objectRoute =
		console?.mode === "managed_support" && route.id === HEALTH_CHECK_DEFAULT_ROUTE
			? ENDPOINT_HEALTH_CHECK_ROUTE
			: healthCheckObjectRoutes.get(route.id);
	const linkedTitle = link(title, objectPath, response.body, objectRoute);
	const spec = check.spec;
	const fields = [
		...healthCheckProbeFields(spec, text),
		...healthCheckThresholds(spec),
		...healthCheckAdditionalProbeFields(spec, text),
	];
	const inventoryFields = new Map([
		["Probe", "probeType"],
		["Response timeout", "probeTimeout"],
		["Interval", "probeInterval"],
		["Expected HTTP status", "probeExpectedStatus"],
		["Host header", "probeHostHeader"],
		["Healthy threshold", "healthyThreshold"],
		["Unhealthy threshold", "unhealthyThreshold"],
	]);
	const { probeJitter } = healthCheckSettings(spec);
	const [status, usage] = await Promise.all([
		site
			? readHealthCheckLocalStatus(client, name, site, scope, text, checkCurrent, signal).catch(() => {
					checkCurrent();
					signal.throwIfAborted();
					return joinInventorySections([
						`### Local Status · ${text(site) ?? "Site"}`,
						"XC could not read Local Status at this site.",
					]);
				})
			: "",
		siteSummary ? readHealthCheckUsage(client, check, scope, checkCurrent, signal) : undefined,
	]);
	const [siteReport, dependencies] = await Promise.all([
		(async () => {
			const summary = usage
				? await readHealthCheckSiteSummary(client, check, scope, usage, text, checkCurrent, signal)
				: undefined;
			const local =
				summary && !site
					? await readReportingSiteLocalStatus(client, name, summary.sites, scope, text, checkCurrent, signal)
					: { overview: status, details: "", coverage: undefined };
			return { summary, local };
		})(),
		usage && readInventoryDependencyChain(client, scope, usage.resources, usage.namespaces, checkCurrent, signal),
	]);
	const usedBy = usage
		? renderInventoryDependencies(
				scope.namespace,
				{ ...usage.resources, ...dependencies?.resources },
				dependencies?.subsets ?? [],
				Object.values(usage.incomplete).some(Boolean) || dependencies?.incomplete === true,
				{ link, text },
				dependencies?.policyAttachments ?? [],
			)
		: undefined;
	const configurationFields = [
		...fields.flatMap(([label, value]) => {
			const column = inventoryFields.get(label);
			if (column && value === text(row.get(column))) return [];
			if (label === "HTTP/2" && row.get("probeHttp2") === "true") return [];
			const inventoryPath = text(row.get("probePath"));
			return [
				[
					label,
					label === "Probe" && inventoryPath && value === `HTTP GET ${inventoryPath}` ? "HTTP GET" : value,
				] as const,
			];
		}),
		["Jitter", probeJitter === row.get("probeJitter") ? undefined : probeJitter],
	] as const;
	const configuration = inventoryValuesTable(configurationFields);
	const markdown = joinInventorySections([
		"## " + linkedTitle,
		...(siteSummary
			? [
					usedBy?.markdown ?? "",
					siteReport.local.overview,
					siteReport.summary?.markdown ?? "",
					configuration,
					siteReport.local.details,
				]
			: [configuration, status]),
	]);
	return {
		markdown,
		consoleLinks,
		...(analyze && {
			analyze: (signal: AbortSignal) => {
				const evidence: HealthCheckAnalysisEvidence = {
					dependencies: usedBy?.evidence,
					probeReports: siteReport.summary?.probeReports,
					probeSettings: Object.fromEntries(configurationFields.filter(([, value]) => Boolean(value))) as Record<
						string,
						string
					>,
					localStatusSites: siteReport.local.coverage,
				};
				return analyze(
					{
						resourceLabel: "Health Check",
						prepare: () => prepareHealthCheckAnalysis(markdown, evidence),
						render: output => renderHealthCheckAnalysis(output, scope.secrets ?? [], evidence),
					},
					signal,
				);
			},
		}),
	};
}
