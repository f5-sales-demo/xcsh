import { expect, spyOn, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { getCellDimensions, parseSgrMouse, setCellDimensions, Text, TUI } from "@f5-sales-demo/pi-tui";
import { inspectionImages } from "@f5-sales-demo/pi-tui/components/image";
import {
	getImageDimensions,
	ImageProtocol,
	setTerminalImageProtocol,
	TERMINAL,
} from "@f5-sales-demo/pi-tui/terminal-capabilities";
import chalk from "chalk";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { Settings } from "../src/config/settings";
import { administrativeLayer, metroBoundary } from "../src/map/regional-edge-boundaries";
import { collectRegionalEdgeMap, selectRegionalEdges } from "../src/map/regional-edge-data";
import { RegionalEdgeExplorer } from "../src/map/regional-edge-explorer";
import {
	countryCamera,
	fitMercatorFrame,
	mapAspect,
	metroCamera,
	projectLatitude,
} from "../src/map/regional-edge-geography";
import { RegionalEdgeMapImage } from "../src/map/regional-edge-map";
import { RegionalEdgeMapRaster } from "../src/map/regional-edge-map-raster";
import { RegionalEdgePanel } from "../src/map/regional-edge-panel";
import { initTheme, setThemeInstance, theme } from "../src/modes/theme/theme";
import { captureNextContextExecution, setContextExecutionDelegatedTenant } from "../src/services/context-execution";
import { joinRegionalEdges, parseRegionalEdges, type RegionalEdge } from "../src/services/regional-edges";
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

test("uses the inventory API coordinate pair for the published PoP", () => {
	const sites = parseRegionalEdges({
		items: [
			{
				metadata: { name: "mtl7-mon" },
				labels: { "ves.io/siteType": "ves-io-re" },
				get_spec: { coordinates: { latitude: 45.512341, longitude: -73.579876 } },
			},
		],
	});
	const site = joinRegionalEdges(groups, sites).matched.mon;
	expect(site).toMatchObject({ name: "mtl7-mon", latitude: 45.512341, longitude: -73.579876 });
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

test("frames the fullscreen Regional Edges dropdown with keyboard and mouse controls", async () => {
	await initTheme(false, "unicode");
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
	let availableRows = 25;
	let panel: RegionalEdgePanel | undefined;
	const close = () => {
		panel?.dispose();
		panel = undefined;
	};
	const openPanel = () => {
		panel = new RegionalEdgePanel(explorer, () => availableRows, close);
	};
	openPanel();
	const paint = (width = 70, height = 25) => {
		availableRows = height;
		return panel?.render(width) ?? [];
	};
	const view = (width?: number, height?: number) => paint(width, height).map(line => Bun.stripANSI(line));
	const key = (data: string) => panel!.handleInput(data);
	const click = (row: number, col: number, button = 0, suffixes = ["M", "m"]) => {
		expect(row).toBeGreaterThanOrEqual(0);
		for (const suffix of suffixes) {
			const report = `\x1b[<${button};${col + 1};${row + 1}${suffix}`;
			const event = parseSgrMouse(report)!;
			panel!.routeMouse(event, event.row, event.col);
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
		expect(rows.some(line => line.startsWith("╰") && line.includes("Esc Close"))).toBe(true);
		expect(rows.join("\n")).not.toContain("Dallas");
		key("\x1b[O");
		key("\x1b[C");
		key("\x1b[D");
		key("\t");
		key("\x1b[Z");
		key("\r");
		view();
		key("\x1b[C");
		expect(view().find(line => line.includes("Montreal"))).toContain(theme.nav.cursor);
		key("\x1b[D");
		expect(view().find(line => line.includes("Canada [current]"))).toContain(theme.nav.cursor);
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
		const graphics = async (selectorOpen = false) => {
			for (let i = 0; i < 100; i++) {
				const frame = paint().join("\n");
				const marker = frame.match(/\x1b\]777;xcsh-image-frame;(\d+);/u);
				if (selectorOpen && !frame.includes("dal3-dal")) {
					await Bun.sleep(10);
					continue;
				}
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
		const pixels = (data: string) => {
			const png = Buffer.from(data, "base64");
			const idat = png.indexOf("IDAT");
			return {
				channels: png[25] === 6 ? 4 : 3,
				raster: inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4))),
			};
		};
		const closed = pixels(firstImage);
		expect([...closed.raster.subarray(25, 28)]).toEqual(Bun.color(theme.getFgHex("borderMuted"), "[rgb]")!);
		key("\r");
		expect(paint().some(line => line.includes("xcsh-image-frame"))).toBe(true);
		const withSelector = pixels(await graphics(true));
		expect(withSelector.channels).toBe(4);
		expect(withSelector.raster[1 + 3 * 16 * 4 + 3]).toBe(0);
		expect(withSelector.raster[4]).toBe(255);
		const y = 580;
		const x = 860;
		const before = y * (1120 * closed.channels + 1) + 1 + x * closed.channels;
		const after = y * (1120 * 4 + 1) + 1 + x * 4;
		expect(withSelector.raster.subarray(after, after + 3)).toEqual(closed.raster.subarray(before, before + 3));
		expect(withSelector.raster[after + 3]).toBe(255);
		key("\x1b[5~");
		expect(view().some(line => line.includes("Metro"))).toBe(true);
		click(
			view().findIndex(line => line.includes("Metro")),
			4,
			64,
			["M"],
		);
		key("\x1b");
		expect(view().find(line => line.includes("Regional Edges"))).toContain("Dallas");
		expect(paint().some(line => line.includes("xcsh-image-frame"))).toBe(true);
		expect(await graphics()).toBe(firstImage);

		key("\r");
		key("\x1b[H");
		view();
		key("\r");
		rows = view();
		expect(rows.find(line => line.includes("Regional Edges"))).toContain("World");

		const bar = rows.findIndex(line => line.includes("Regional Edges"));
		click(bar, 5);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(true);
		click(bar, 5);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(false);
		click(bar, 5);
		view();
		click(bar + 1, 55);
		expect(view().some(line => line.includes("Regional Edges ▴"))).toBe(false);

		click(bar, 5);
		// A terminal can send Page Down and Enter in the same input batch as the opener.
		key("\x1b[6~");
		key("\r");
		expect(view().find(line => line.includes("Regional Edges"))).toContain("Metro");
		click(bar, 5);
		view();
		close();
		expect(view().some(line => line.includes("Regional Edges"))).toBe(false);
		expect(stops).toBe(1);
		openPanel();
		view();
		key("\t");
		key("\x1b[D");
		key("\x1b[C");
		key("\r");
		expect(view().some(line => line.includes("Regional Edges"))).toBe(false);
		expect(stops).toBe(2);
	} finally {
		close();
		chalk.level = colorLevel;
		setCellDimensions(cells);
		setTerminalImageProtocol(protocol);
	}
});

test("the fullscreen map receives mouse input and returns to the conversation on Escape", async () => {
	await initTheme(false, "unicode");
	const writes: string[] = [];
	const terminal = new (class extends VirtualTerminal {
		override write(data: string): void {
			writes.push(data);
			super.write(data);
		}
	})(70, 24);
	const ui = new TUI(terminal);
	ui.addChild(new Text("Conversation draft", 0, 0));
	const data = selectRegionalEdges(groups, matches, { query: "Canada" });
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => true,
		showImages: () => true,
		requestRender: () => ui.requestRender(),
	});
	const panel = new RegionalEdgePanel(
		explorer,
		() => terminal.rows,
		() => overlay.hide(),
	);
	const protocol = TERMINAL.imageProtocol;
	setTerminalImageProtocol(ImageProtocol.Kitty);
	ui.start();
	const overlay = ui.showOverlay(panel, { fullscreen: true });
	const screen = async () => {
		await Bun.sleep(20);
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	try {
		expect(await screen()).toContain("Regional Edges ▾");
		expect(await screen()).not.toContain("Conversation draft");
		for (let i = 0; i < 50 && !writes.some(data => data.includes("\x1b_Ga=T")); i++) await Bun.sleep(10);
		const graphicFrame = writes.find(data => data.includes("\x1b_Ga=T"));
		expect(graphicFrame?.match(/\x1b\[\d+;1H/g)).toHaveLength(terminal.rows);
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		expect(await screen()).toContain("Regional Edges ▴");
		expect(await screen()).toContain("Dallas");
		terminal.sendInput("\x1b");
		expect(await screen()).toContain("Regional Edges ▾");
		terminal.sendInput("\x1b");
		expect(await screen()).toContain("Conversation draft");
	} finally {
		overlay.hide();
		panel.dispose();
		ui.stop();
		setTerminalImageProtocol(protocol);
	}
});

test("keeps a Kitty map placed through mouse selection and the final zoom frame", async () => {
	await initTheme(false, "unicode");
	const protocol = TERMINAL.imageProtocol;
	const cells = getCellDimensions();
	const writes: string[] = [];
	const terminal = new (class extends VirtualTerminal {
		override write(data: string): void {
			writes.push(data);
			super.write(data);
		}
	})(100, 32);
	const ui = new TUI(terminal);
	const data = selectRegionalEdges(groups, matches, { query: "Canada" });
	let reducedMotion = false;
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 27,
		reducedMotion: () => reducedMotion,
		showImages: () => true,
		requestRender: () => ui.requestRender(),
	});
	const panel = new RegionalEdgePanel(
		explorer,
		() => terminal.rows,
		() => overlay.hide(),
	);
	const marker = /\x1b\]777;xcsh-image-frame;(\d+);\d+;(\d+);(\d+);(\d+)\x07/u;
	const graphic = () => writes.findLast(write => marker.test(write))?.match(marker) ?? undefined;
	const waitFor = async <T>(read: () => T | undefined | false): Promise<T> => {
		const deadline = Date.now() + 2500;
		do {
			const found = read();
			if (found) return found;
			await Bun.sleep(5);
		} while (Date.now() < deadline);
		throw new Error("Timed out waiting for a fullscreen map frame");
	};
	const click = (row: number) => {
		expect(row).toBeGreaterThanOrEqual(0);
		terminal.sendInput(`\x1b[<0;6;${row + 1}M`);
		terminal.sendInput(`\x1b[<0;6;${row + 1}m`);
	};
	const pause = () => ({ entered: false, release: Promise.withResolvers<void>() });
	let pending: ReturnType<typeof pause> | undefined;
	const pauses = [pause(), pause(), pause()];
	const encode = RegionalEdgeMapRaster.prototype.png;
	const encoder = spyOn(RegionalEdgeMapRaster.prototype, "png").mockImplementation(async function (
		this: RegionalEdgeMapRaster,
		cutout,
	) {
		const holding = pending;
		pending = undefined;
		if (holding) {
			holding.entered = true;
			await holding.release.promise;
		}
		return encode.call(this, cutout);
	});
	setCellDimensions({ widthPx: 16, heightPx: 33 });
	setTerminalImageProtocol(ImageProtocol.Kitty);
	ui.start();
	const overlay = ui.showOverlay(panel, { fullscreen: true });
	let now = performance.now();
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		const initial = await waitFor(graphic);
		const opening = writes.length;
		pending = pauses[0]!;
		click(0);
		await waitFor(() => pauses[0]!.entered);
		const whileOpening = writes.slice(opening).join("");
		pauses[0]!.release.resolve();
		await waitFor(() => graphic()?.[1] !== initial[1] && graphic());
		const viewport = await terminal.flushAndGetViewport();
		const montreal = viewport.findIndex(line => line.includes("Montreal"));
		pending = pauses[1]!;
		click(montreal);
		await waitFor(() => pauses[1]!.entered);
		const whileStarting = await waitFor(graphic);
		now += 200;
		pauses[1]!.release.resolve();
		const moving = await waitFor(() => graphic()?.[1] !== whileStarting[1] && graphic());

		pending = pauses[2]!;
		reducedMotion = true;
		ui.requestRender();
		await waitFor(() => pauses[2]!.entered);
		const settling = graphic()!;
		pauses[2]!.release.resolve();
		const final = await waitFor(() => graphic()?.[1] !== settling[1] && graphic());
		expect(moving.slice(2)).toEqual(["27", "1600", "891"]);
		expect(final.slice(2)).toEqual(["27", "1600", "891"]);

		const placed = new Set<string>();
		for (const write of writes) {
			const replacement = write.match(marker);
			if (replacement) placed.add(replacement[1]!);
			for (const retirement of write.matchAll(/\x1b_Ga=d,d=I,i=(\d+),q=2;/gu)) {
				if (!placed.has(retirement[1]!)) continue;
				expect(replacement).toBeDefined();
				expect(retirement.index!).toBeGreaterThan(replacement!.index!);
				expect(retirement.index!).toBeLessThan(write.indexOf("\x1b[?2026l"));
				placed.delete(retirement[1]!);
			}
		}
		expect([...placed]).toEqual([final[1]!]);
		expect(whileOpening).toContain("Regional Edges ▴");
		expect(whileOpening).not.toContain("\x1b_Ga=T");

		const closing = writes.length;
		overlay.hide();
		const restored = await waitFor(() => writes.slice(closing).find(write => write.includes("\x1b[?1049l")));
		expect(restored).toContain(`\x1b[?1049l\x1b_Ga=d,d=I,i=${final[1]},q=2;`);
	} finally {
		clock.mockRestore();
		for (const paused of pauses) paused.release.resolve();
		encoder.mockRestore();
		overlay.hide();
		ui.stop();
		setTerminalImageProtocol(protocol);
		setCellDimensions(cells);
	}
});

test("keeps controls responsive and renders only the latest native canvas behind a slow encoder", async () => {
	await initTheme(false, "unicode");
	const protocol = TERMINAL.imageProtocol;
	const cells = getCellDimensions();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const started: number[] = [];
	const encode = RegionalEdgeMapRaster.prototype.png;
	const pending = spyOn(RegionalEdgeMapRaster.prototype, "png").mockImplementation(function (
		this: RegionalEdgeMapRaster,
		cutout,
	) {
		started.push(this.width);
		if (started.length === 1) {
			entered.resolve();
			return release.promise.then(() => encode.call(this, cutout));
		}
		return encode.call(this, cutout);
	});
	const data = selectRegionalEdges(groups, matches, { query: "Canada" });
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 45,
		reducedMotion: () => false,
		showImages: () => true,
		requestRender() {},
	});
	let closed = false;
	const panel = new RegionalEdgePanel(
		explorer,
		() => 52,
		() => {
			closed = true;
			panel.dispose();
		},
	);
	setCellDimensions({ widthPx: 16, heightPx: 33 });
	setTerminalImageProtocol(ImageProtocol.Kitty);
	try {
		panel.render(100);
		await entered.promise;
		expect(started).toEqual([1600]);
		panel.handleInput("\t");
		expect(Bun.stripANSI(panel.render(128)[0]!)).toContain(`${theme.nav.cursor} Close`);
		panel.render(164);
		await Bun.sleep(0);
		expect(started).toEqual([1600]);
		release.resolve();

		const deadline = performance.now() + 2000;
		let image: string | undefined;
		while (performance.now() < deadline) {
			image = panel.render(164).find(line => TERMINAL.isImageLine(line));
			if (image) break;
			await Bun.sleep(5);
		}
		expect(started).toEqual([1600, 2624]);
		expect(image).toContain(";45;2624;1485\x07");

		panel.render(140);
		const { closeStart } = explorer.bar;
		for (const suffix of ["M", "m"]) {
			const event = parseSgrMouse(`\x1b[<0;${closeStart + 1};1${suffix}`)!;
			panel.routeMouse(event, event.row, event.col);
		}
		expect(closed).toBe(true);
		await Bun.sleep(0);
		expect(started).toEqual([1600, 2624]);
	} finally {
		release.resolve();
		panel.dispose();
		pending.mockRestore();
		setTerminalImageProtocol(protocol);
		setCellDimensions(cells);
	}
});

for (const [from, to, arrow, duration] of [
	["North America", "Canada", "C", 1200],
	["Canada", "Montreal", "C", 1500],
	["Montreal", "Canada", "D", 1500],
] as const) {
	test(`keeps the ${from} to ${to} camera moving and settles by ${duration} ms`, async () => {
		await initTheme(false, "unicode");
		const origin = selectRegionalEdges(groups, matches, { query: from });
		let data = selectRegionalEdges(groups, matches, { query: to });
		let renderRequests = 0;
		const explorer = new RegionalEdgeExplorer({
			data: () => data,
			mapStyle: () => "braille",
			maxRows: () => 27,
			reducedMotion: () => false,
			requestRender: () => renderRequests++,
		});
		const render = () => explorer.render(100).slice(1, -1).join("\n");
		let now = Math.floor(performance.now());
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const advance = async (milliseconds: number) => {
			for (let elapsed = 0; elapsed < milliseconds; elapsed += 50) {
				const previousRequests = renderRequests;
				const deadline = Date.now() + 500;
				now += 50;
				while (renderRequests === previousRequests && Date.now() < deadline) await Bun.sleep(5);
				expect(renderRequests).toBeGreaterThan(previousRequests);
			}
		};
		try {
			const destination = render();
			data = origin;
			explorer.reset();
			const initial = render();
			explorer.openDropdown(16);
			explorer.handleInput(`\x1b[${arrow}`);
			explorer.handleInput("\r");
			await advance(600);
			const moving = render();
			expect(moving === initial).toBe(false);
			expect(moving === destination).toBe(false);
			await advance(600);
			if (duration > 1200) {
				expect(render() === destination).toBe(false);
				await advance(duration - 1200);
			}
			expect(render() === destination).toBe(true);
		} finally {
			explorer.unmount();
			clock.mockRestore();
		}
	});
}

test("centers Portugal on Lisbon and leaves the Atlantic islands out of the default frame", () => {
	const lisbon = { name: "ls1-lis", latitude: 38.72, longitude: -9.14 };
	const [west, south, east, north] = fitMercatorFrame(countryCamera("Portugal", [lisbon])!, mapAspect, false);
	expect((west + east) / 2).toBeCloseTo(lisbon.longitude, 8);
	expect((projectLatitude(south) + projectLatitude(north)) / 2).toBeCloseTo(projectLatitude(lisbon.latitude), 8);
	expect(east - west).toBeCloseTo(7, 8);
	expect(west).toBeGreaterThan(-16); // Madeira and the Azores lie farther west.
});

test("preserves the Toronto–Montréal country frame", () => {
	const [west, south, east, north] = countryCamera("Canada", [matches.mon, matches.tor])!;
	expect(west).toBeCloseTo(-80, 8);
	expect(east).toBeCloseTo(-73, 8);
	expect(projectLatitude(north) - projectLatitude(south)).toBeCloseTo(3, 8);
	expect((projectLatitude(south) + projectLatitude(north)) / 2).toBeCloseTo(
		(projectLatitude(matches.mon.latitude) + projectLatitude(matches.tor.latitude)) / 2,
		8,
	);
});

test("pads both axes around widely separated cities", () => {
	const cities = [
		{ name: "Seattle", latitude: 47.61, longitude: -122.33 },
		{ name: "Miami", latitude: 25.76, longitude: -80.19 },
	];
	const [west, south, east, north] = countryCamera("United States", cities)!;
	expect((west + east) / 2).toBeCloseTo((-122.33 - 80.19) / 2, 8);
	expect(east - west).toBeCloseTo((-80.19 + 122.33) * 1.12, 8);
	expect((projectLatitude(south) + projectLatitude(north)) / 2).toBeCloseTo(
		(projectLatitude(47.61) + projectLatitude(25.76)) / 2,
		8,
	);
	expect(projectLatitude(north) - projectLatitude(south)).toBeCloseTo(
		(projectLatitude(47.61) - projectLatitude(25.76)) * 1.12,
		8,
	);
});

test("uses geographic country bounds when all site coordinates are missing or invalid", () => {
	const unavailable = [
		{ name: "missing" },
		{ name: "partial", latitude: 40 },
		{ name: "non-finite", latitude: NaN, longitude: Infinity },
		{ name: "out-of-range latitude", latitude: 91, longitude: 0 },
		{ name: "out-of-range longitude", latitude: 0, longitude: -181 },
	];
	const bounds = countryCamera("Portugal", [])!;
	expect(bounds[0]).toBeLessThan(-25);
	expect(countryCamera("Portugal", unavailable)).toEqual(bounds);
	const lisbon = { name: "Lisbon", latitude: 38.72, longitude: -9.14 };
	expect(countryCamera("Portugal", [...unavailable, lisbon])).toEqual(countryCamera("Portugal", [lisbon]));
	expect(countryCamera("Unknown country", unavailable)).toBeUndefined();
});

test.each([
	["HK", "Hong Kong", 22.32, 114.17],
	["SG", "Singapore", 1.34, 103.82],
])("preserves the detailed %s framing while it contains all territory sites", (code, name, latitude, longitude) => {
	const limits = metroBoundary(code, name)!.bounds!;
	const sites = [{ name, latitude, longitude }];
	expect(countryCamera(name, sites, limits)).toEqual(metroCamera(limits, sites));
	expect(countryCamera(name, [], limits)).toEqual(metroCamera(limits, []));
	const outlying = [...sites, { name: "outlying site", latitude, longitude: longitude + 2 }];
	const fitted = countryCamera(name, outlying, limits)!;
	expect(fitted).toEqual(countryCamera(name, outlying)!);
	expect(fitted[0]).toBeLessThan(longitude);
	expect(fitted[2]).toBeGreaterThan(longitude + 2);
});

test("keeps in-frame neighboring Regional Edges after selecting Japan", async () => {
	await initTheme(false, "unicode");
	const asia = region("as", "Asia", [
		member("tok", "Tokyo, Japan"),
		member("osk", "Osaka, Japan"),
		member("sel", "Seoul, South Korea"),
	]);
	const fixture = [asia, region("na", "North America", [member("dal", "Dallas, TX, United States")])];
	const inventory = {
		tok: { name: "tok", latitude: 35.68, longitude: 139.76 },
		osk: { name: "osk", latitude: 34.69, longitude: 135.5 },
		sel: { name: "sel", latitude: 37.57, longitude: 126.98 },
		dal: matches.dal,
	};
	let data = selectRegionalEdges(fixture, inventory, {});
	let mapRows = 50;
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "quadrants",
		maxRows: () => mapRows,
		reducedMotion: () => true,
		requestRender: () => {},
	});
	const cells = getCellDimensions();
	setCellDimensions({ widthPx: 16, heightPx: 33 });
	const header = () => Bun.stripANSI(explorer.render(164, 16)[1]!);
	try {
		expect(header()).toContain("World · ● 4 API sites");
		explorer.openDropdown(16);
		explorer.handleInput("\x1b[C");
		explorer.handleInput("\x1b[C");
		explorer.handleInput("\r");
		expect(header()).toContain("Japan · ● 2 API sites");

		explorer.openDropdown(16);
		expect(header()).toContain("Japan · ● 2 API sites");
		expect(explorer.dropdown?.lines.some(line => line.includes("Japan [current]"))).toBe(true);
		explorer.handleInput("\x1b");
		expect(header()).toContain("Japan · ● 2 API sites");

		// Add a northern Japan site so the expanded longitude span can reach Seoul.
		const sendai = member("sdj", "Sendai, Japan");
		const widerFixture = [{ ...asia, members: [...asia.members, sendai] }, fixture[1]!];
		const widerInventory = { ...inventory, sdj: { name: "sdj", latitude: 38.27, longitude: 140.87 } };
		data = selectRegionalEdges(widerFixture, widerInventory, { query: "Japan" });
		expect(header()).toContain("Japan · ● 3 API sites");
		mapRows = 10;
		expect(header()).toContain("Japan · ● 4 API sites");

		explorer.reset();
		data = selectRegionalEdges(widerFixture, widerInventory, { query: "Japan", componentIds: ["tok", "osk", "sdj"] });
		expect(header()).toContain("Japan · ● 3 API sites");
	} finally {
		explorer.unmount();
		setCellDimensions(cells);
	}
});

test("passes through fitted geographic waypoints in both directions", async () => {
	await initTheme(false, "unicode");
	const previousProtocol = TERMINAL.imageProtocol;
	let data = selectRegionalEdges(groups, matches, {});
	let renderRequests = 0;
	let reducedMotion = false;
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 27,
		reducedMotion: () => reducedMotion,
		showImages: () => true,
		requestRender: () => renderRequests++,
	});
	const image = spyOn(RegionalEdgeMapImage.prototype, "render").mockReturnValue(undefined);
	let now = Math.floor(performance.now());
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	setTerminalImageProtocol(ImageProtocol.Kitty);

	const bounds = () => {
		explorer.render(100);
		return image.mock.lastCall![0].bounds;
	};
	const startAt = (query: string) => {
		data = selectRegionalEdges(groups, matches, { query });
		explorer.reset();
		return bounds();
	};
	const entries = ["World", "North America", "Canada", "Montreal", "Toronto", "United States", "Dallas"];
	const select = (name: string) => {
		explorer.openDropdown(16);
		explorer.handleInput("\x1b[H");
		for (let i = 0; i < entries.indexOf(name); i++) explorer.handleInput("\x1b[B");
		explorer.handleInput("\r");
	};
	const advance = async (milliseconds: number) => {
		for (let elapsed = 0; elapsed < milliseconds; ) {
			const before = renderRequests;
			const deadline = Date.now() + 500;
			const step = Math.min(50, milliseconds - elapsed);
			now += step;
			elapsed += step;
			while (renderRequests === before && Date.now() < deadline) await Bun.sleep(5);
			expect(renderRequests).toBeGreaterThan(before);
		}
	};
	const expectBounds = (expected: ReturnType<typeof bounds>) => {
		for (const [axis, value] of bounds().entries()) expect(value).toBeCloseTo(expected[axis]!, 8);
	};
	try {
		const fitted = new Map(entries.map(name => [name, startAt(name)] as const));
		for (const [from, to, stops] of [
			[
				"World",
				"Montreal",
				[
					["North America", 1200],
					["Canada", 1200],
					["Montreal", 1500],
				],
			],
			[
				"Montreal",
				"World",
				[
					["Canada", 1500],
					["North America", 1200],
					["World", 1200],
				],
			],
			[
				"World",
				"Canada",
				[
					["North America", 1200],
					["Canada", 1200],
				],
			],
			[
				"North America",
				"Montreal",
				[
					["Canada", 1200],
					["Montreal", 1500],
				],
			],
			[
				"Toronto",
				"Dallas",
				[
					["Canada", 1500],
					["North America", 1200],
					["United States", 1200],
					["Dallas", 1500],
				],
			],
		] as const) {
			startAt(from);
			select(to);
			expectBounds(fitted.get(from)!);
			const directMetroRoute = (from === "World" && to === "Montreal") || (from === "Montreal" && to === "World");
			const logWidth = () => {
				const [west, , east] = bounds();
				return Math.log(east - west);
			};
			let elapsed = 0;
			for (const [waypoint, duration] of stops) {
				if (directMetroRoute && waypoint !== to) {
					const interval = 25;
					await advance(duration - elapsed - interval);
					const before = logWidth();
					await advance(interval);
					expectBounds(fitted.get(waypoint)!);
					const scale = logWidth();
					await advance(interval);
					const incoming = (scale - before) / interval;
					const outgoing = (logWidth() - scale) / interval;
					expect(Math.abs(incoming)).toBeGreaterThan(0.00005);
					expect(Math.abs(outgoing)).toBeGreaterThan(0.00005);
					expect(Math.sign(outgoing)).toBe(Math.sign(incoming));
					expect(Math.abs(outgoing / incoming - 1)).toBeLessThan(0.25);
					elapsed = interval;
				} else {
					await advance(duration - elapsed);
					expectBounds(fitted.get(waypoint)!);
				}
			}
		}
		startAt("World");
		select("Montreal");
		await advance(650);
		const moving = bounds();
		select("Canada");
		expectBounds(moving);
		await advance(1200);
		expectBounds(fitted.get("Canada")!);

		startAt("World");
		reducedMotion = true;
		select("Montreal");
		expectBounds(fitted.get("Montreal")!);
	} finally {
		explorer.unmount();
		clock.mockRestore();
		image.mockRestore();
		setTerminalImageProtocol(previousProtocol);
	}
}, 20_000);

test("uses Canada's international and subdivision palette at country zoom", async () => {
	await initTheme(false, "unicode");
	// Include sites near land boundaries so the clipped country views exercise both layers.
	const europe = region("eu", "Europe", [
		member("lon", "London, United Kingdom"),
		member("bfs", "Belfast, United Kingdom"),
	]);
	const northAmerica = region("na", "North America", [...north.members, member("sea", "Seattle, WA, United States")]);
	const fixture = [northAmerica, europe];
	const inventory = {
		...matches,
		lon: { name: "lon", latitude: 51.507, longitude: -0.128 },
		bfs: { name: "bfs", latitude: 54.597, longitude: -5.93 },
		sea: { name: "sea", latitude: 47.61, longitude: -122.33 },
	};
	let data = selectRegionalEdges(fixture, inventory, {});
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 50,
		reducedMotion: () => true,
		showImages: () => true,
		requestRender: () => {},
	});
	const previousProtocol = TERMINAL.imageProtocol;
	const image = spyOn(RegionalEdgeMapImage.prototype, "render").mockReturnValue(undefined);
	setTerminalImageProtocol(ImageProtocol.Kitty);
	const bordersAt = (query: string) => {
		data = selectRegionalEdges(fixture, inventory, { query });
		explorer.reset();
		explorer.render(164);
		return image.mock.lastCall![3];
	};
	try {
		for (const country of ["Canada", "United States", "United Kingdom"]) {
			const borders = bordersAt(country);
			expect(borders.find(layer => layer.kind === "countries")?.color).toEqual([227, 187, 121]);
			expect(borders.find(layer => layer.kind === "subdivisions")?.color).toEqual([145, 191, 229]);
			expect(borders.find(layer => layer.kind === "countries")?.segments.length).toBeGreaterThan(0);
			expect(borders.find(layer => layer.kind === "subdivisions")?.segments.length).toBeGreaterThan(0);
		}
		expect(bordersAt("North America").find(layer => layer.kind === "countries")?.color).toEqual([111, 140, 163]);
	} finally {
		explorer.unmount();
		image.mockRestore();
		setTerminalImageProtocol(previousProtocol);
	}
});

test("uses UK constituent-country boundaries at country zoom", () => {
	const paths = administrativeLayer("GB")!.paths;
	const scotland = paths.find(
		([west, south, east, north]) => west! < -3 && east! > -2.2 && south! > 54.9 && north! > 55.7,
	);
	const wales = paths.find(
		([west, south, east, north]) => west! < -3.1 && east! > -2.7 && south! < 51.8 && north! > 53.1,
	);
	expect(scotland).toBeDefined();
	expect(wales).toBeDefined();
	expect(paths.length).toBeLessThan(15);
});

test("keeps the detailed metro land at the start of a zoom out", async () => {
	await initTheme(false, "unicode");
	const protocol = TERMINAL.imageProtocol;
	const sites = { bom: { name: "bom1", latitude: 19.09, longitude: 72.87 } };
	const data = selectRegionalEdges([region("asia", "Asia", [member("bom", "Mumbai, India")])], sites, {
		query: "Mumbai",
	});
	const detail = metroBoundary("IN", "Mumbai")?.land;
	expect(detail).toBeDefined();
	let reducedMotion = false;
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 27,
		reducedMotion: () => reducedMotion,
		showImages: () => true,
		requestRender() {},
	});
	const image = spyOn(RegionalEdgeMapImage.prototype, "render").mockReturnValue(undefined);
	setTerminalImageProtocol(ImageProtocol.Kitty);
	try {
		explorer.render(100);
		expect(image.mock.lastCall?.[0].land).toBe(detail);
		explorer.openDropdown(16);
		explorer.handleInput("\x1b[H");
		explorer.handleInput("\r");
		explorer.render(100);
		expect(image.mock.lastCall?.[0].land).toBe(detail);
		reducedMotion = true;
		explorer.render(100);
		expect(image.mock.lastCall?.[0].land).not.toBe(detail);
	} finally {
		explorer.unmount();
		image.mockRestore();
		setTerminalImageProtocol(protocol);
	}
});

test("still renders intermediate native frames when the first render outlasts the zoom", async () => {
	await initTheme(false, "unicode");
	const protocol = TERMINAL.imageProtocol;
	const cells = getCellDimensions();
	const canada = selectRegionalEdges(groups, matches, { query: "Canada" });
	let data = selectRegionalEdges(groups, matches, { query: "Montreal" });
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "auto",
		maxRows: () => 27,
		reducedMotion: () => false,
		showImages: () => true,
		requestRender() {},
	});
	setCellDimensions({ widthPx: 16, heightPx: 33 });
	setTerminalImageProtocol(ImageProtocol.Kitty);

	const paint = () => {
		const rows = explorer.render(100);
		const marker = rows.find(line => TERMINAL.isImageLine(line))?.match(/\x1b\]777;xcsh-image-frame;(\d+);/u);
		return marker && inspectionImages().find(image => image.id === Number(marker[1]));
	};
	const nextFrame = async () => {
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			const image = paint();
			if (image) {
				expect(getImageDimensions(image.data, image.mimeType)).toEqual({ widthPx: 1600, heightPx: 891 });
				return image.data;
			}
			await Bun.sleep(5);
		}
		throw new Error("Timed out waiting for the next native map frame");
	};
	try {
		const direct = await nextFrame();
		data = canada;
		explorer.reset();
		const initial = await nextFrame();
		let now = performance.now();
		const clock = spyOn(performance, "now").mockImplementation(() => now);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const encode = RegionalEdgeMapRaster.prototype.png;
		const encoder = spyOn(RegionalEdgeMapRaster.prototype, "png").mockImplementationOnce(async function (
			this: RegionalEdgeMapRaster,
			cutout,
		) {
			started.resolve();
			await release.promise;
			return encode.call(this, cutout);
		});
		try {
			explorer.openDropdown(16);
			explorer.handleInput("\x1b[C");
			explorer.handleInput("\r");
			paint();
			now += 16;
			await started.promise;
			now += 1700;
			release.resolve();

			const intermediate = new Set<string>();
			const deadline = Date.now() + 2000;
			let image = paint();
			while (image?.data !== direct && Date.now() < deadline) {
				if (image && image.data !== initial) {
					expect(getImageDimensions(image.data, image.mimeType)).toEqual({ widthPx: 1600, heightPx: 891 });
					intermediate.add(image.data);
				}
				now += 16;
				await Bun.sleep(10);
				image = paint();
			}
			expect(image?.data === direct).toBe(true);
			expect(intermediate.size).toBeGreaterThanOrEqual(3);
		} finally {
			release.resolve();
			encoder.mockRestore();
			clock.mockRestore();
		}
	} finally {
		explorer.unmount();
		setTerminalImageProtocol(protocol);
		setCellDimensions(cells);
	}
});

function xtermColor(value: number, isRgb: boolean): number[] {
	if (isRgb) return [value >> 16, (value >> 8) & 255, value & 255];
	expect(value).toBeGreaterThanOrEqual(16);
	if (value >= 232) return Array<number>(3).fill(8 + (value - 232) * 10);
	const steps = [0, 95, 135, 175, 215, 255];
	const index = value - 16;
	return [steps[Math.floor(index / 36)]!, steps[Math.floor(index / 6) % 6]!, steps[index % 6]!];
}

function wcagLuminance(channels: number[]): number {
	const [r, g, b] = channels.map(value => {
		const srgb = value / 255;
		return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
	});
	return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
}

test("keeps Regional Edge controls and the selector readable across terminal themes and widths", async () => {
	const previousTheme = theme;
	const previousColor = Bun.env.COLORTERM;
	const previousTerm = Bun.env.TERM;
	const extra = region(
		"asia",
		"Asia",
		Array.from({ length: 24 }, (_, i) => member(`fixture-${i}`, `Fixture ${i}, Japan`)),
	);
	const data = selectRegionalEdges([extra, ...groups], matches, { query: "Canada" });
	try {
		for (const palette of ["truecolor", "256color"] as const) {
			Bun.env.TERM = "linux";
			Bun.env.COLORTERM = palette === "truecolor" ? "truecolor" : "";
			for (const themeSlot of ["dark", "light"] as const) {
				for (const symbols of ["unicode", "ascii"] as const) {
					await initTheme(false, symbols, false, undefined, undefined, themeSlot);
					expect(theme.getColorMode()).toBe(palette);
					const cursor = theme.nav.cursor;
					for (const [width, height] of [
						[60, 20],
						[80, 24],
						[100, 32],
						[140, 40],
					] as const) {
						const terminal = new VirtualTerminal(width, height);
						let closed = false;
						const explorer = new RegionalEdgeExplorer({
							data: () => data,
							mapStyle: () => "braille",
							reducedMotion: () => true,
							maxRows: () => terminal.rows - 3,
							requestRender() {},
						});
						const panel = new RegionalEdgePanel(
							explorer,
							() => terminal.rows,
							() => {
								closed = true;
							},
						);
						const draw = async () => {
							terminal.write(`\x1b[H\x1b[2J${panel.render(terminal.columns).join("\x1b[0m\r\n")}`);
							return terminal.flushAndGetViewport();
						};
						const contrast = (rows: string[], label: string, minimum = 4.5, row?: number, column?: number) => {
							const y = row ?? rows.findIndex(line => line.includes(label));
							const col = column ?? rows[y]?.indexOf(label) ?? -1;
							expect(col, label).toBeGreaterThanOrEqual(0);
							for (let i = 0; i < label.length; i++) {
								if (label[i] === " ") continue;
								const cell = terminal.getCell(y, col + i)!;
								expect(cell.isFgDefault(), label).toBe(false);
								expect(cell.isBgDefault(), label).toBe(false);
								const fg = wcagLuminance(xtermColor(cell.getFgColor(), cell.isFgRGB()));
								const bg = wcagLuminance(xtermColor(cell.getBgColor(), cell.isBgRGB()));
								expect(
									(Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05),
									`${palette} ${themeSlot} ${symbols} ${width}×${height} ${label}`,
								).toBeGreaterThanOrEqual(minimum);
							}
						};
						try {
							let rows = await draw();
							contrast(rows, "Regional Edges");
							contrast(rows, "Canada", 4.5, 0);
							contrast(rows, "Close", 4.5, 0);
							contrast(rows, cursor, 3, 0);
							contrast(rows, "Enter Open");

							panel.handleInput("\t");
							rows = await draw();
							expect(rows[0]).toContain(`${cursor} Close`);
							contrast(rows, "Enter Close");
							panel.handleInput("\x1b[Z");
							panel.handleInput("\r");
							rows = await draw();
							const current = rows.findIndex(line => line.includes("Canada [current]"));
							contrast(rows, "[current]");
							contrast(rows, cursor, 3, current);
							contrast(rows, symbols === "ascii" ? "[+]" : "[✓]");
							contrast(rows, "Esc Back");
							contrast(rows, "PgUp/Dn");
							const menu = explorer.dropdown!;
							const scrollRow = menu.top + menu.lines.length - 2;
							const scrollCol = menu.left + menu.width - 1;
							const scrollCue = symbols === "ascii" ? "v" : "↓";
							expect(rows[scrollRow]?.[scrollCol]).toBe(scrollCue);
							contrast(rows, scrollCue, 3, scrollRow, scrollCol);

							panel.handleInput("\x1b[C");
							terminal.resize(width === 60 ? 80 : 60, height === 20 ? 24 : 20);
							rows = await draw();
							const montreal = rows.findIndex(line => line.includes("Montreal"));
							contrast(rows, "Montreal", 4.5, montreal);
							contrast(rows, cursor, 3, montreal);
							expect(rows.some(line => line.includes("Canada [current]"))).toBe(true);
							panel.handleInput("\x1b");
							rows = await draw();
							expect(rows[0]).toContain(`${cursor} Regional Edges`);
							panel.handleInput("\t");
							panel.handleInput("\r");
							expect(closed).toBe(true);
						} finally {
							panel.dispose();
						}
					}
				}
			}
		}
	} finally {
		if (previousColor === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previousColor;
		if (previousTerm === undefined) delete Bun.env.TERM;
		else Bun.env.TERM = previousTerm;
		setThemeInstance(previousTheme);
	}
}, 15000);
