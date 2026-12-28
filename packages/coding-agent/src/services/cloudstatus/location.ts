import type { Settings } from "../../config/settings";
import {
	type ContextExecutionSnapshot,
	consoleContextChangeSignal,
	isUnchangedConsoleExecution,
} from "../context-execution";
import { collectNetwork } from "../network-evidence/collector";
import { joinRegionalEdgeComponents, readRegionalEdges } from "../regional-edges";
import { F5_STATUSPAGE, object, text } from "../statuspage/statuspage";

const inventorySource = "F5 Distributed Cloud Regional Edge inventory API (active context)";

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
						source: inventorySource,
						sites: coordinates,
					},
					...publicReport,
				}
			: publicReport;
	} finally {
		inventoryController.abort();
	}
}

// The installed client presents authenticated coordinates directly for prepared location requests.
export function cloudstatusLocationAnswer(value: unknown): string | undefined {
	const report = object(value);
	const inventory = object(report.authenticated_inventory);
	const sites = Array.isArray(inventory.sites) ? inventory.sites.map(object) : [];
	if (!sites.length || inventory.source !== inventorySource) return undefined;

	const coordinates = sites.flatMap(site => {
		const { latitude, longitude } = site;
		const name = text(site.name);
		const code = text(site.site_code);
		if (!name || !code || typeof latitude !== "number" || typeof longitude !== "number") return [];
		return [`| ${literal(name)} | ${literal(code)} | ${latitude} | ${longitude} |`];
	});
	if (!coordinates.length) return undefined;

	const facts = object(report.facts);
	const records = Array.isArray(facts.location_records) ? facts.location_records.map(object) : [];
	const components = records.length
		? records.map(record => object(record.component))
		: Array.isArray(facts.edge_components)
			? facts.edge_components.map(object)
			: [];
	const published = components.flatMap(component => {
		const name = text(component.name);
		const status = text(component.status);
		return name ? [status ? `${literal(name)} (${literal(status)})` : literal(name)] : [];
	});
	const facilities = new Map<string, string>();
	const candidates = [...records, facts].flatMap(record =>
		Array.isArray(record.direct_metro_facilities) ? record.direct_metro_facilities.map(object) : [],
	);
	for (const facility of candidates) {
		const id = String(facility.id ?? "");
		const name = text(facility.name);
		if (/^\d+$/.test(id) && name) facilities.set(id, `[${literal(name)}](https://www.peeringdb.com/fac/${id})`);
	}

	return [
		`**${inventorySource}**`,
		"",
		"| Public PoP | API site code | Latitude | Longitude |",
		"| --- | --- | ---: | ---: |",
		...coordinates,
		"",
		"**Public evidence**",
		"",
		`F5 lists these PoPs. [F5 public status feed](${F5_STATUSPAGE}/api/v2/components.json)`,
		"",
		...published.map(component => `- ${component}`),
		...(facilities.size
			? [
					"",
					"PeeringDB records F5 network presence at these facilities.",
					"",
					...[...facilities.values()].map(facility => `- ${facility}`),
				]
			: []),
	].join("\n");
}

function literal(value: string): string {
	return value.replace(/\p{Cc}/gu, " ").replace(/[\\\x60*_{}[\]<>|]/g, "\\$&");
}
