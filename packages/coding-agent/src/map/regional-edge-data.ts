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
	const active = new Map<string, StatusGroup>();
	for (const { group, member } of candidates) {
		let selection = active.get(group.id);
		if (!selection) {
			selection = { ...group, members: [] };
			active.set(group.id, selection);
		}
		selection.members.push(member);
	}
	let focus: string | undefined;
	const first = candidates[0];
	if (first && active.size === 1) {
		if (first.names[0] === query || !matched) focus = `region:${first.group.id}`;
		else if (candidates.every(item => item.country === first.country)) {
			const country = `country:${first.group.id}:${first.country}`;
			const sameMetro = candidates.every(item => item.metro === first.metro);
			focus = sameMetro && first.names[1] !== query ? `pop:${first.member.id}` : country;
		}
	}
	return { groups: [...active.values()], matched, focus };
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
	options.onPublic({ ...publicData, message: "Reading Regional Edge metadata…" });
	const sites = await inventory;
	signal.throwIfAborted();
	if (!isUnchangedConsoleExecution(settings, snapshot)) return publicData;
	if (!sites) return { ...publicData, message: "Regional Edge metadata unavailable for the active context." };
	return selectRegionalEdges(groups, joinRegionalEdges(groups, sites).matched, request);
}
