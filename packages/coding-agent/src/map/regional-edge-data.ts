import { type ContextExecutionSnapshot, isUnchangedConsoleExecution } from "../services/context-execution";
import {
	joinRegionalEdges,
	type RegionalEdge,
	readRegionalEdges,
	regionalEdgeCodes,
	regionalEdgeLocation,
} from "../services/regional-edges";
import { type StatusGroup, StatuspageClient } from "../services/statuspage/statuspage";

export interface RegionalEdgeMapRequest {
	query?: string;
	componentIds?: readonly string[];
}

export interface RegionalEdgeMapData {
	groups: readonly StatusGroup[];
	matched?: Readonly<Record<string, RegionalEdge>>;
	focus?: string;
	queryMatches?: readonly string[];
	message?: string;
}

export function normalizeGeography(value: string): string {
	return value.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
}

export function selectRegionalEdges(
	groups: readonly StatusGroup[],
	matched: Readonly<Record<string, RegionalEdge>> | undefined,
	request: RegionalEdgeMapRequest,
): RegionalEdgeMapData {
	const ids = request.componentIds && new Set(request.componentIds);
	const selected = ids
		? groups.flatMap(group => {
				const members = group.members.filter(member => ids.has(member.id));
				return members.length ? [{ ...group, members }] : [];
			})
		: groups;
	const query = normalizeGeography(request.query ?? "");
	if (!query || query === "world") return { groups: selected, matched };

	const locations = selected.flatMap(group =>
		group.members.map(member => {
			const { country, metro } = regionalEdgeLocation(member.name);
			const site = matched?.[member.id]?.name;
			const names = [group.name.replace(/\s+PoPs$/i, ""), country, metro, member.name].map(normalizeGeography);
			const codes = new Set(regionalEdgeCodes(member.name));
			if (site) codes.add(normalizeGeography(site));
			return { group, member, country, metro, names, codes };
		}),
	);
	const exact = locations.filter(item => item.names.includes(query) || item.codes.has(query));
	const terms = query.split(/\s*(?:,|\bor\b|\band\b)\s*/).filter(Boolean);
	const candidates =
		exact.length > 0
			? exact
			: locations.filter(item =>
					terms.some(term => item.names.some(name => name.includes(term)) || item.codes.has(term)),
				);
	const first = candidates[0];
	let focus: string | undefined;
	if (first && (exact.length || terms.length === 1) && candidates.every(item => item.group === first.group)) {
		if (first.names[0]!.includes(query)) focus = `region:${first.group.id}`;
		else if (candidates.every(item => item.country === first.country)) {
			const sameMetro = candidates.every(item => item.metro === first.metro);
			if (first.names[1]!.includes(query)) focus = `country:${first.group.id}:${first.country}`;
			else if (sameMetro) focus = `pop:${first.member.id}`;
		}
	}
	return {
		groups: selected,
		matched,
		focus,
		queryMatches: candidates.map(({ member }) => member.id),
		message: candidates.length ? undefined : `No Regional Edges match “${request.query}”.`,
	};
}

export async function collectRegionalEdgeMap(
	request: RegionalEdgeMapRequest,
	options: {
		settings: Parameters<typeof isUnchangedConsoleExecution>[0];
		snapshot: ContextExecutionSnapshot;
		signal: AbortSignal;
		onPublic(data: RegionalEdgeMapData): void;
		client?: Pick<StatuspageClient, "regionalEdgeGroups">;
		readSites?: typeof readRegionalEdges;
	},
): Promise<RegionalEdgeMapData> {
	const { signal, settings, snapshot } = options;
	signal.throwIfAborted();
	const read = (options.readSites ?? readRegionalEdges)(snapshot, signal);
	const inventory = read?.catch(() => undefined);
	const groups = await (options.client ?? new StatuspageClient()).regionalEdgeGroups(signal);
	signal.throwIfAborted();
	const publicData = selectRegionalEdges(groups, undefined, request);
	if (!inventory) return publicData;
	options.onPublic({ ...publicData, message: publicData.message ?? "Reading Regional Edge metadata…" });
	const sites = await inventory;
	signal.throwIfAborted();
	if (!isUnchangedConsoleExecution(settings, snapshot)) return publicData;
	if (!sites)
		return {
			...publicData,
			message: publicData.message ?? "Regional Edge metadata unavailable for the active context.",
		};
	return selectRegionalEdges(groups, joinRegionalEdges(groups, sites).matched, request);
}
