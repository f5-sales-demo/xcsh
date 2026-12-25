import type { ConsoleInventoryRoute } from "../internal-urls/console-inventory-types";
import type { ConsoleContext } from "../internal-urls/console-links";
import type { InventoryResourceDocument } from "../modes/components/artifact-destination";
import { type InventorySubject, namedInventoryItem } from "./console-inventory";
import {
	ENDPOINT_HEALTH_CHECK_ROUTE,
	HEALTH_CHECK_COLLECTION_PATH,
	HEALTH_CHECK_DEFAULT_ROUTE,
	healthCheckObjectRoutes,
	healthCheckProbeFields,
	healthCheckSettings,
	healthCheckThresholds,
} from "./health-check-inventory";
import { inventoryResourceDocument, inventoryValuesTable, joinInventorySections } from "./inventory-resource-document";
import { readOriginPoolChildren } from "./origin-pool-children";
import { ORIGIN_POOL_COLLECTION_PATH } from "./origin-pool-inventory";
import type { XCSHApiClient } from "./xcsh-api-client";

export function hasInventoryResourceReader(path: string | undefined): boolean {
	return path === ORIGIN_POOL_COLLECTION_PATH || path === HEALTH_CHECK_COLLECTION_PATH;
}

export async function readInventoryResourceDocument(
	client: XCSHApiClient,
	route: ConsoleInventoryRoute,
	name: string,
	scope: InventorySubject & { namespace: string },
	row: ReadonlyMap<string, string | null>,
	checkCurrent: () => void,
	signal: AbortSignal,
	console?: ConsoleContext,
): Promise<InventoryResourceDocument | undefined> {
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
		);
	if (path !== HEALTH_CHECK_COLLECTION_PATH) return;
	const { text, link, consoleLinks } = inventoryResourceDocument(scope.secrets ?? [], console);
	const heading = `## Health Check · ${text(scope.namespace)}`;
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
	const consoleLink = link("Open in Console", objectPath, response.body, objectRoute);
	const spec = check.spec;
	const fields = healthCheckProbeFields(spec, text);
	const { probeJitter } = healthCheckSettings(spec);
	return {
		markdown: joinInventorySections([
			heading,
			consoleLinks.size ? consoleLink : "",
			inventoryValuesTable([
				...fields.filter(([label, value]) => {
					const column =
						label === "Probe"
							? "probeType"
							: label === "Response timeout"
								? "probeTimeout"
								: label === "Interval"
									? "probeInterval"
									: undefined;
					return !column || value !== row.get(column);
				}),
				...healthCheckThresholds(spec),
				["Jitter", probeJitter === row.get("probeJitter") ? undefined : probeJitter],
			]),
		]),
		consoleLinks,
	};
}
