import { expect, test } from "bun:test";
import { parseSgrMouse, Text } from "@f5-sales-demo/pi-tui";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@f5-sales-demo/pi-tui/terminal-capabilities";
import { Settings } from "../src/config/settings";
import { collectRegionalEdgeMap, selectRegionalEdges } from "../src/map/regional-edge-data";
import { RegionalEdgeExplorer } from "../src/map/regional-edge-explorer";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";
import { captureNextContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import type { RegionalEdge } from "../src/services/regional-edges";
import type { StatusGroup } from "../src/services/statuspage/statuspage";
import { createTools, type ToolSession } from "../src/tools";

const member = (id: string, name: string) => ({ id, name, status: "operational", description: "" });
function region(id: string, name: string, members: StatusGroup["members"]): StatusGroup {
	return { ...member(id, `${name} PoPs`), regional: true, members };
}
const north = region("na", "North America", [
	member("mon", "Montreal, Canada"),
	member("tor", "Toronto, Canada"),
	member("dal", "Dallas, TX, United States"),
]);
const south = region("sa", "South America", [member("sp", "São Paulo (sp1), Brazil")]);
const groups = [north, south];
const matches = {
	mon: { name: "mtl7-mon", latitude: 45.5, longitude: -73.6 },
	tor: { name: "tr2-tor", latitude: 43.7, longitude: -79.4 },
	dal: { name: "dal3-dal", latitude: 32.8, longitude: -96.8 },
	sp: { name: "sp1", latitude: -23.5, longitude: -46.6 },
};

test("focuses continents, countries, accented metros, and site codes", () => {
	expect(selectRegionalEdges(groups, matches, { query: "North America" }).focus).toBe("region:na");
	expect(selectRegionalEdges(groups, matches, { query: "Canada" }).focus).toBe("country:na:Canada");
	expect(selectRegionalEdges(groups, matches, { query: "Montréal" }).focus).toBe("pop:mon");
	expect(selectRegionalEdges(groups, matches, { query: "mtl7-mon" }).focus).toBe("pop:mon");
	const publicScope = selectRegionalEdges(groups, undefined, { query: "mtl7-mon" });
	expect(publicScope.groups).toEqual(groups);
	expect(publicScope.queryMatches).toEqual(["mon"]);
	expect(publicScope.focus).toBe("pop:mon");
	expect(selectRegionalEdges(groups, undefined, { query: "Canada" }).focus).toBe("country:na:Canada");
	expect(publicScope.matched).toBeUndefined();
	const unmatched = selectRegionalEdges(groups, matches, { query: "Nowhere" });
	expect(unmatched.groups).toEqual(groups);
	expect(unmatched.queryMatches).toEqual([]);
	expect(unmatched.message).toContain("No Regional Edges match");
});

test("combines multiple matches and filters a saved component selection against fresh data", () => {
	expect(selectRegionalEdges(groups, matches, { query: "America" }).groups).toEqual(groups);
	const combined = selectRegionalEdges(groups, matches, { query: "Montréal and Dallas" });
	expect(combined.groups).toEqual(groups);
	expect(combined.queryMatches).toEqual(["mon", "dal"]);
	expect(combined.focus).toBeUndefined();
	expect(selectRegionalEdges(groups, matches, { query: "Montréal or Toronto" }).focus).toBeUndefined();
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

test("projects the Regional Edges dropdown with transcript keyboard and mouse controls", async () => {
	await initTheme(false, "unicode");
	let session = "one";
	const viewport = new TranscriptViewport(
		() => session,
		() => "F4",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender() {},
		},
	);
	const extended = [
		...groups,
		region(
			"as",
			"Asia",
			Array.from({ length: 22 }, (_, i) => member(`city${i}`, `Metro ${i}, Japan`)),
		),
	];
	let data = selectRegionalEdges(extended, undefined, { query: "Canada" });
	let stops = 0;
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => true,
		showImages: () => true,
		requestRender() {},
		suspend: () => stops++,
	});
	viewport.addChild(new Text("Earlier transcript", 0, 0));
	viewport.openRegionalEdgeMap(explorer);
	const paint = (width = 70, height = 25) => {
		const source = viewport.render(width);
		return viewport.paint(viewport.project(source, height, width), 0, width, height);
	};
	const view = (width?: number, height?: number) => paint(width, height).map(line => Bun.stripANSI(line));
	const key = (data: string) => viewport.handleMapKey(data) || viewport.handleLinkKey(data);
	const click = (row: number, col: number, button = 0, suffixes = ["M", "m"]) => {
		expect(row).toBeGreaterThanOrEqual(0);
		for (const suffix of suffixes) {
			const event = parseSgrMouse(`\x1b[<${button};${col + 1};${row + 1}${suffix}`)!;
			viewport.routeMouse(event, event.row, event.col);
		}
	};
	const protocol = TERMINAL.imageProtocol;
	setTerminalImageProtocol(ImageProtocol.Kitty);
	try {
		let rows = view();
		expect(rows.find(line => line.includes("Regional Edges"))).toContain("Canada");
		expect(rows.join("\n")).not.toContain("Dallas");
		expect(viewport.focusLink()).toBe(true);
		expect(key("\r")).toBe(true);
		rows = view();
		expect(rows.some(line => line.includes("Montreal"))).toBe(true);
		expect(rows.some(line => line.includes("Dallas"))).toBe(true);

		data = selectRegionalEdges(extended, matches, { query: "Canada" });
		rows = view(38, 14);
		expect(rows.some(line => line.includes("Canada"))).toBe(true);
		expect(rows.some(line => line.includes("Dallas"))).toBe(true);
		click(
			rows.findIndex(line => line.includes("Dallas")),
			6,
		);
		expect(view().find(line => line.includes("Regional Edges"))).toContain("Dallas");

		const graphics = async () => {
			for (let i = 0; i < 50; i++) {
				if (paint().some(line => line.includes("xcsh-image-frame"))) return true;
				await Bun.sleep(10);
			}
			return false;
		};
		expect(await graphics()).toBe(true);
		expect(key("\r")).toBe(true);
		expect(paint().some(line => line.includes("xcsh-image-frame"))).toBe(false);
		expect(key("\x1b[5~")).toBe(true);
		expect(view().some(line => line.includes("Metro"))).toBe(true);
		click(
			view().findIndex(line => line.includes("Metro")),
			4,
			64,
			["M"],
		);
		expect(key("\x1b")).toBe(true);
		expect(view().find(line => line.includes("Regional Edges"))).toContain("Dallas");
		expect(await graphics()).toBe(true);

		expect(key("\r")).toBe(true);
		expect(key("\x1b[H")).toBe(true);
		view();
		expect(key("\r")).toBe(true);
		rows = view();
		expect(rows.find(line => line.includes("Regional Edges"))).toContain("World");

		const bar = rows.findIndex(line => line.includes("Regional Edges"));
		click(bar, 2);
		expect(view().some(line => line.includes("╯"))).toBe(true);
		click(bar, 2);
		expect(view().some(line => line.includes("╯"))).toBe(false);
		click(bar, 2);
		view();
		click(bar - 1, 0);
		expect(view().some(line => line.includes("╯"))).toBe(false);

		click(bar, 2);
		view();
		session = "two";
		expect(view().some(line => line.includes("Regional Edges"))).toBe(false);
		expect(stops).toBe(1);
	} finally {
		viewport.clear();
		setTerminalImageProtocol(protocol);
	}
});
