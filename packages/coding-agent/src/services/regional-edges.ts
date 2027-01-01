import type { ContextExecutionSnapshot } from "./context-execution";
import { object, type StatusComponent, type StatusGroup, text } from "./statuspage/statuspage";
import { XCSHApiClient } from "./xcsh-api-client";
import { XCSH_API_TOKEN, XCSH_API_URL, XCSH_LOGIN_PROFILE } from "./xcsh-env";

export interface RegionalEdge {
	name: string;
	country?: string;
	region?: string;
	latitude?: number;
	longitude?: number;
	resiliencyZone?: string;
	state?: string;
}

export interface RegionalEdgeEnrichment {
	matched: Record<string, RegionalEdge>;
	unmatched: RegionalEdge[];
}

// Statuspage PoP names without a code, reviewed against the tenant site inventory.
const aliases = new Map([
	["amsterdam, netherlands", "ams9-ams"],
	["atlanta, ga, united states", "at1-atl"],
	["chennai, india", "sif-che"],
	["chicago, il, united states", "ch2-chi"],
	["dubai, united arab emirates", "dx1-dxb"],
	["hong kong, asia", "hk2-hkg"],
	["jakarta, indonesia", "jk1-jkt"],
	["lisbon, portugal", "ls1-lis"],
	["madrid, spain", "md2-mad"],
	["melbourne, australia", "me1-mel"],
	["milan, italy", "mil1-mil"],
	["montreal, canada", "mtl7-mon"],
	["osaka, japan", "os1-osa"],
	["querétaro, mexico", "qro1-mx"],
	["seattle, wa, united states", "wes-sea"],
	["seoul, south korea", "sel1-kr"],
	["stockholm, sweden", "sto6-sto"],
	["sydney, australia", "sy5-syd"],
	["tel aviv, israel", "sds3-tel"],
	["tokyo, japan", "ty8-tky"],
	["toronto, canada", "tr2-tor"],
]);

const edgeCode = /\(([a-z0-9-]*[0-9][a-z0-9-]*)\)/i;

export function regionalEdgeLocation(name: string): {
	country: string;
	state?: string;
	metro: string;
	networkOnly: boolean;
} {
	const [place = name, ...qualifiers] = name.split(/,\s*/);
	const countryLabel = qualifiers.pop()?.trim();
	const network = /\s+\(Network\)$/i;
	const metro = place.replace(edgeCode, "").trim();
	const country = countryLabel?.replace(network, "") || "Country not listed";
	return {
		country: country === "Asia" && metro === "Hong Kong" ? "Hong Kong" : country,
		state: qualifiers.join(", ") || undefined,
		metro,
		networkOnly: network.test(name),
	};
}

function reviewedAlias(name: string): string | undefined {
	const normalized = name.normalize("NFC").toLowerCase();
	return aliases.get(normalized === "montréal, canada" ? "montreal, canada" : normalized);
}

export function regionalEdgePublicQuery(query: string): string {
	const normalized = query.toLowerCase();
	for (const [name, code] of aliases) if (code === normalized) return name;
	return query;
}

export function regionalEdgeCodes(name: string): string[] {
	const normalized = name.normalize("NFC").toLowerCase();
	const code = edgeCode.exec(normalized)?.[1];
	const alias = reviewedAlias(name);
	return [...new Set([code, alias].filter((value): value is string => value !== undefined))];
}

function coordinate(raw: unknown, limit: number): number | undefined {
	return typeof raw === "number" && Number.isFinite(raw) && Math.abs(raw) <= limit ? raw : undefined;
}

export function parseRegionalEdges(value: unknown): RegionalEdge[] {
	const data = object(value);
	if (!Array.isArray(data.items) || (Array.isArray(data.errors) && data.errors.length > 0))
		throw new Error("Regional Edge inventory is incomplete.");
	return data.items.flatMap(raw => {
		const item = object(raw);
		const labels = object(item.labels);
		const metadata = object(item.metadata);
		const spec = object(item.get_spec);
		const name = text(item.name ?? metadata.name);
		if (!/^[a-z0-9][a-z0-9-]{0,126}$/i.test(name)) return [];
		if (labels["ves.io/siteType"] && labels["ves.io/siteType"] !== "ves-io-re") return [];
		const coordinates = object(spec.coordinates ?? item.coordinates);
		const latitude = coordinate(coordinates.latitude, 90);
		const longitude = coordinate(coordinates.longitude, 180);
		return [
			{
				name,
				country: text(labels["ves.io/country"]) || undefined,
				region: text(labels["ves.io/region"] ?? spec.region) || undefined,
				...(latitude !== undefined && longitude !== undefined ? { latitude, longitude } : {}),
				resiliencyZone: text(labels["ves.io/resiliency-zone"] ?? labels["ves.io/resiliencyZone"]) || undefined,
				state: text(spec.site_state ?? item.site_state) || undefined,
			},
		];
	});
}

export function joinRegionalEdges(
	groups: readonly StatusGroup[],
	sites: readonly RegionalEdge[],
): RegionalEdgeEnrichment {
	return joinRegionalEdgeComponents(
		groups.filter(group => group.regional).flatMap(group => group.members),
		sites,
	);
}

export function joinRegionalEdgeComponents(
	components: readonly Pick<StatusComponent, "id" | "name">[],
	sites: readonly RegionalEdge[],
): RegionalEdgeEnrichment {
	const proposed = components.flatMap(component => {
		const code = edgeCode.exec(component.name.toLowerCase())?.[1];
		const alias = reviewedAlias(component.name);
		const matches = sites.filter(site =>
			alias
				? site.name === alias
				: code &&
					(site.name === code ||
						(site.name.startsWith(`${code}-`) && /^[a-z]+$/.test(site.name.slice(code.length + 1)))),
		);
		return matches.length === 1 ? [{ id: component.id, site: matches[0]! }] : [];
	});
	const counts = new Map<string, number>();
	for (const { site } of proposed) counts.set(site.name, (counts.get(site.name) ?? 0) + 1);
	const matched = Object.fromEntries(
		proposed.filter(({ site }) => counts.get(site.name) === 1).map(({ id, site }) => [id, site]),
	);
	const assigned = new Set(Object.values(matched));
	return { matched, unmatched: sites.filter(site => !assigned.has(site)) };
}

export function readRegionalEdges(
	snapshot: ContextExecutionSnapshot,
	signal?: AbortSignal,
): Promise<RegionalEdge[]> | undefined {
	const { authority, environment, delegatedTenant } = snapshot;
	const apiUrl = environment[XCSH_API_URL];
	const apiToken = environment[XCSH_API_TOKEN];
	if (authority !== "context" || !environment[XCSH_LOGIN_PROFILE] || !apiUrl || !apiToken) return undefined;
	const client = new XCSHApiClient({ apiUrl, apiToken, delegatedTenant });
	return client.readRegionalEdgeInventory(signal).then(result => {
		if (result.status !== 200 || result.invalidBody)
			throw new Error(`Regional Edge inventory unavailable (HTTP ${result.status}).`);
		return parseRegionalEdges(result.body);
	});
}
