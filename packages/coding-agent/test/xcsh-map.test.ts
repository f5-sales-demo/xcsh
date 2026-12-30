import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { getCellDimensions, parseSgrMouse, setCellDimensions, Text } from "@f5-sales-demo/pi-tui";
import { inspectionImages } from "@f5-sales-demo/pi-tui/components/image";
import {
	getImageDimensions,
	ImageProtocol,
	setTerminalImageProtocol,
	TERMINAL,
} from "@f5-sales-demo/pi-tui/terminal-capabilities";
import chalk from "chalk";
import { Settings } from "../src/config/settings";
import { collectRegionalEdgeMap, selectRegionalEdges } from "../src/map/regional-edge-data";
import { RegionalEdgeExplorer } from "../src/map/regional-edge-explorer";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme, theme } from "../src/modes/theme/theme";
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
		mapStyle: () => "auto",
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
			const report = `\x1b[<${button};${col + 1};${row + 1}${suffix}`;
			expect(viewport.handleMapKey(report)).toBe(false);
			const event = parseSgrMouse(report)!;
			viewport.routeMouse(event, event.row, event.col);
		}
	};
	const protocol = TERMINAL.imageProtocol;
	const colorLevel = chalk.level;
	const cells = getCellDimensions();
	const braille = /[\u2801-\u28ff]/u;
	setCellDimensions({ widthPx: 16, heightPx: 33 });
	setTerminalImageProtocol(null);
	chalk.level = 1;
	try {
		let rows = view();
		const header = rows.find(line => line.includes("Regional Edges"));
		expect(header).toContain("Canada");
		expect(header).toMatch(/^╭─ .*╮$/u);
		expect(rows.some(line => /^╰─+╯$/u.test(line))).toBe(true);
		expect(rows.join("\n")).not.toContain("Dallas");
		expect(key("\x1b[O")).toBe(false);
		expect(key("\x1b[C")).toBe(true);
		expect(key("\x1b[D")).toBe(true);
		expect(key("\t")).toBe(true);
		expect(key("\x1b[Z")).toBe(true);
		expect(key("\r")).toBe(true);
		view();
		expect(key("\x1b[C")).toBe(true);
		expect(paint().find(line => line.includes("Montreal"))).toContain("\x1b[7m");
		expect(key("\x1b[D")).toBe(true);
		expect(paint().find(line => line.includes("Canada") && line.includes("│"))).toContain("\x1b[7m");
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

		expect(view().join("\n")).not.toMatch(braille);
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const graphics = async () => {
			for (let i = 0; i < 100; i++) {
				const marker = paint()
					.join("\n")
					.match(/\x1b\]777;xcsh-image-frame;(\d+);/u);
				const image = marker && inspectionImages().find(image => image.id === Number(marker[1]));
				if (image) {
					expect(getImageDimensions(image.data, image.mimeType)).toEqual({ widthPx: 1120, heightPx: 627 });
					return image.data;
				}
				await Bun.sleep(10);
			}
			throw new Error("The map did not produce a Kitty image at the measured cell resolution.");
		};
		const firstImage = await graphics();
		const png = Buffer.from(firstImage, "base64");
		const idat = png.indexOf("IDAT");
		const scanlines = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
		expect([...scanlines.subarray(25, 28)]).toEqual(Bun.color(theme.getFgHex("borderMuted"), "[rgb]")!);
		expect(key("\x1b[<35;1;1M")).toBe(false);
		expect(key("\r")).toBe(true);
		const open = paint().join("\n");
		expect(open).not.toContain("xcsh-image-frame");
		expect(Bun.stripANSI(open)).toMatch(braille);
		expect(Bun.stripANSI(open)).not.toMatch(/[\u2580-\u259f]/u);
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
		expect(paint().some(line => line.includes("xcsh-image-frame"))).toBe(true);
		expect(await graphics()).toBe(firstImage);

		expect(key("\r")).toBe(true);
		expect(key("\x1b[H")).toBe(true);
		view();
		expect(key("\r")).toBe(true);
		rows = view();
		expect(rows.find(line => line.includes("Regional Edges"))).toContain("World");

		const bar = rows.findIndex(line => line.includes("Regional Edges"));
		click(bar, 5);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(true);
		click(bar, 5);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(false);
		click(bar, 5);
		view();
		click(bar - 1, 0);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(false);

		click(bar, 5);
		// A terminal can send Page Down and Enter in the same input batch as the opener.
		expect(key("\x1b[6~")).toBe(true);
		expect(key("\r")).toBe(true);
		expect(view().find(line => line.includes("Regional Edges"))).toContain("Metro");
		click(bar, 5);
		view();
		session = "two";
		expect(view().some(line => line.includes("Regional Edges"))).toBe(false);
		expect(stops).toBe(1);
		viewport.openRegionalEdgeMap(explorer);
		view();
		expect(key("\t")).toBe(true);
		expect(key("\x1b[D")).toBe(true);
		expect(key("\x1b[C")).toBe(true);
		expect(key("\r")).toBe(true);
		expect(view().some(line => line.includes("Regional Edges"))).toBe(false);
		expect(stops).toBe(2);
	} finally {
		viewport.clear();
		chalk.level = colorLevel;
		setCellDimensions(cells);
		setTerminalImageProtocol(protocol);
	}
});
