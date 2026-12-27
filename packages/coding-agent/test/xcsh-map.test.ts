import { expect, test } from "bun:test";
import { Settings } from "../src/config/settings";
import { collectRegionalEdgeMap, selectRegionalEdges } from "../src/map/regional-edge-data";
import { captureNextContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import type { RegionalEdge } from "../src/services/regional-edges";
import type { StatusGroup } from "../src/services/statuspage/statuspage";
import { createTools, type ToolSession } from "../src/tools";

const member = (id: string, name: string) => ({ id, name, status: "operational", description: "" });
function region(id: string, name: string, members: StatusGroup["members"]): StatusGroup {
	return { ...member(id, `${name} PoPs`), regional: true, members };
}
const north = region("na", "North America", [member("mon", "Montreal, Canada"), member("tor", "Toronto, Canada")]);
const south = region("sa", "South America", [member("sp", "São Paulo (sp1), Brazil")]);
const groups = [north, south];
const matches = {
	mon: { name: "mtl7-mon", latitude: 45.5, longitude: -73.6 },
	tor: { name: "tr2-tor", latitude: 43.7, longitude: -79.4 },
	sp: { name: "sp1", latitude: -23.5, longitude: -46.6 },
};

test("focuses continents, countries, accented metros, and site codes", () => {
	expect(selectRegionalEdges(groups, matches, { query: "North America" }).focus).toBe("region:na");
	expect(selectRegionalEdges(groups, matches, { query: "Canada" }).focus).toBe("country:na:Canada");
	expect(selectRegionalEdges(groups, matches, { query: "Montréal" }).focus).toBe("pop:mon");
	expect(selectRegionalEdges(groups, matches, { query: "mtl7-mon" }).focus).toBe("pop:mon");
	const publicScope = selectRegionalEdges(groups, undefined, { query: "mtl7-mon" });
	expect(publicScope.groups[0]?.members).toEqual([north.members[0]!]);
	expect(publicScope.matched).toBeUndefined();
	expect(selectRegionalEdges(groups, matches, { query: "Nowhere" }).groups).toEqual([]);
});

test("combines multiple matches and filters a saved component selection against fresh data", () => {
	expect(selectRegionalEdges(groups, matches, { query: "America" }).groups).toEqual(groups);
	expect(
		selectRegionalEdges(groups, matches, { query: "Montréal and São Paulo" }).groups.map(group => group.id),
	).toEqual(["na", "sa"]);
	const filtered = selectRegionalEdges(groups, matches, { componentIds: ["mon", "removed"] });
	expect(filtered.groups.flatMap(group => group.members.map(site => site.id))).toEqual(["mon"]);
	expect(selectRegionalEdges(groups, matches, { componentIds: [] }).groups).toEqual([]);
});

test("publishes public data first and discards enriched results after a context change", async () => {
	const settings = Settings.isolated({});
	const snapshot = captureNextContextExecution(settings);
	const inventory = Promise.withResolvers<RegionalEdge[]>();
	const publicReport = Promise.withResolvers<ReturnType<typeof selectRegionalEdges>>();
	const result = collectRegionalEdgeMap(
		{ query: "Canada" },
		{
			settings,
			snapshot,
			signal: new AbortController().signal,
			onPublic: publicReport.resolve,
			client: { regionalEdgeGroups: async () => groups },
			readSites: () => inventory.promise,
		},
	);
	expect((await publicReport.promise).matched).toBeUndefined();
	setContextExecutionDelegatedTenant(settings, "https://fixture.example.test");
	inventory.resolve(Object.values(matches));
	expect((await result).matched).toBeUndefined();
});

test("passes cancellation to each reader and does not publish a late result", async () => {
	const settings = Settings.isolated({});
	const controller = new AbortController();
	const reads: (AbortSignal | undefined)[] = [];
	const pending = Promise.withResolvers<StatusGroup[]>();
	const publicReports: ReturnType<typeof selectRegionalEdges>[] = [];
	const result = collectRegionalEdgeMap(
		{},
		{
			settings,
			snapshot: captureNextContextExecution(settings),
			signal: controller.signal,
			onPublic: value => publicReports.push(value),
			client: {
				regionalEdgeGroups: signal => {
					reads.push(signal);
					return pending.promise;
				},
			},
			readSites: (_, signal) => {
				reads.push(signal);
				return Promise.resolve(Object.values(matches));
			},
		},
	);
	controller.abort();
	pending.resolve(groups);
	await expect(result).rejects.toThrow();
	expect(reads).toEqual([controller.signal, controller.signal]);
	expect(publicReports).toEqual([]);
});

test("Cloudstatus and Map can be enabled independently of each other and render_map", async () => {
	const session = { cwd: process.cwd(), hasUI: false, settings: Settings.isolated({}) } as ToolSession;
	for (const name of ["xcsh_cloudstatus", "xcsh_map"]) {
		const tools = await createTools(session, [name]);
		expect(tools.map(tool => tool.name)).toEqual([name]);
	}
});
