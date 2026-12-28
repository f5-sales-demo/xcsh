import type { Settings } from "../../config/settings";
import {
	type ContextExecutionSnapshot,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../context-execution";
import { collectNetwork } from "../network-evidence/collector";
import { joinRegionalEdgeComponents, readRegionalEdges } from "../regional-edges";
import { object, text } from "../statuspage/statuspage";

interface AuthenticatedInventoryLocation {
	component_id: string;
	name: string;
	site_code: string;
	latitude: number;
	longitude: number;
}

type LocationEvidence = Record<string, unknown> & {
	authenticated_inventory?: { source: string; sites: AuthenticatedInventoryLocation[] };
};

export function publicLocationEvidenceOnly(question: string): boolean {
	return (
		/\bpublic[- ]only\b|\b(?:only|exclusively)\s+(?:use\s+)?(?:public|publicly available)\s+(?:sources?|data|evidence)\b/i.test(
			question,
		) ||
		/\b(?:public|publicly available)\s+(?:sources?|data|evidence)\s+(?:only|exclusively)\b/i.test(question) ||
		/\b(?:without|no|exclude|(?:do not|don['’]t)\s+(?:use|query|access|consult))\s+(?:using\s+|querying\s+)?(?:(?:the|any)\s+)?(?:tenant (?:API|data|inventory)|(?:authenticated|private) (?:sources?|data|evidence|inventory)|(?:active|current) (?:tenant|context))\b/i.test(
			question,
		)
	);
}

export async function collectCloudstatusLocations(
	operation: "location" | "locations",
	query: string,
	options: {
		settings: Settings;
		snapshot: ContextExecutionSnapshot;
		signal?: AbortSignal;
		publicOnly?: boolean;
		collectPublic?: typeof collectNetwork;
		readSites?: typeof readRegionalEdges;
	},
): Promise<LocationEvidence> {
	const { settings, snapshot, signal } = options;
	signal?.throwIfAborted();
	const inventoryController = new AbortController();
	const current = () => isUnchangedConsoleExecution(settings, snapshot);
	try {
		const inventory =
			!options.publicOnly && snapshot.authority === "context" && current()
				? (options.readSites ?? readRegionalEdges)(
						snapshot,
						AbortSignal.any([
							inventoryController.signal,
							consoleContextChangeSignal(settings),
							...(signal ? [signal] : []),
						]),
					)?.catch(() => undefined)
				: undefined;
		const publicReport = await (options.collectPublic ?? collectNetwork)(operation, query, signal);
		signal?.throwIfAborted();
		if (!inventory || !current()) return publicReport;
		const sites = await inventory;
		signal?.throwIfAborted();
		if (!sites || !current()) return publicReport;

		const facts = object(publicReport.facts);
		const raw = operation === "locations" ? facts.location_records : facts.edge_components;
		if (!Array.isArray(raw)) return publicReport;
		const components = raw.flatMap(entry => {
			const component = operation === "locations" ? object(object(entry).component) : object(entry);
			const id = text(component.id);
			const name = text(component.name);
			return id && name ? [{ id, name }] : [];
		});
		const unique = [...Map.groupBy(components, component => component.id).values()].flatMap(group =>
			group.length === 1 ? group : [],
		);
		const matched = joinRegionalEdgeComponents(unique, sites).matched;
		const coordinates = unique.flatMap(({ id, name }) => {
			const site = Object.hasOwn(matched, id) ? matched[id] : undefined;
			if (site?.latitude === undefined || site.longitude === undefined) return [];
			return [{ component_id: id, name, site_code: site.name, latitude: site.latitude, longitude: site.longitude }];
		});
		return coordinates.length
			? {
					authenticated_inventory: {
						source: "F5 Distributed Cloud Regional Edge inventory API (active context)",
						sites: coordinates,
					},
					...publicReport,
				}
			: publicReport;
	} finally {
		inventoryController.abort();
	}
}
