import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import {
	getCellDimensions,
	getImageDimensions,
	ImageProtocol,
	parseSgrMouse,
	setCellDimensions,
	setTerminalImageProtocol,
	TERMINAL,
	TUI,
	visibleWidth,
} from "@f5-sales-demo/pi-tui";
import { inspectionImages } from "@f5-sales-demo/pi-tui/components/image";
import chalk from "chalk";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { Settings } from "../src/config/settings";
import {
	administrativeLayer,
	metroBoundary,
	metroWater,
	projectBoundaries,
	transitionWaterFrame,
	waterForViewport,
} from "../src/map/regional-edge-boundaries";
import { selectRegionalEdges } from "../src/map/regional-edge-data";
import { RegionalEdgeExplorer } from "../src/map/regional-edge-explorer";
import {
	type CameraLeg,
	countryCamera,
	createCameraPath,
	fitMercatorFrame,
	fitNorthAnchoredFrame,
	interpolateCamera,
	type MapBounds,
	mapAspect,
	metroCamera,
	projectLatitude,
	regionCamera,
	unprojectLatitude,
	worldBounds,
	zoomProgress,
} from "../src/map/regional-edge-geography";
import { RegionalEdgeMapImage, regionalEdgeMapSize, renderRegionalEdgeMap } from "../src/map/regional-edge-map";
import { regionalEdgeLand } from "../src/map/regional-edge-map-land";
import { RegionalEdgeMapRaster } from "../src/map/regional-edge-map-raster";
import { RegionalEdgePanel } from "../src/map/regional-edge-panel";
import { AssistantMessageComponent } from "../src/modes/components/assistant-message";
import { CloudstatusCardComponent } from "../src/modes/components/cloudstatus-card";
import { createTextGutter } from "../src/modes/components/gutter-block";
import { placeTranscriptTooltip, type TranscriptTooltip } from "../src/modes/components/transcript-tooltip";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { getSymbolTheme, initTheme, theme } from "../src/modes/theme/theme";
import { summarizeCloudstatusEvidence } from "../src/services/cloudstatus/anomaly-summary";
import { type CloudstatusReport, cloudstatusSummary } from "../src/services/cloudstatus/briefing";
import {
	F5_STATUSPAGE,
	type StatusGroup,
	type StatusNotice,
	StatuspageClient,
} from "../src/services/statuspage/statuspage";
import { assistantMsg } from "./utilities";

function popMarkerInk(): string {
	return Bun.color("#96ff6c", theme.getColorMode() === "truecolor" ? "ansi-16m" : "ansi-256")!;
}

const days = Array.from({ length: 90 }, (_, i) => ({
	date: new Date(Date.UTC(2026, 8, 27 + i)).toISOString().slice(0, 10),
	outages: i === 4 ? { p: 403 } : {},
	related_events: i === 4 ? [{ name: "A related incident", code: "incident123" }] : [],
}));
const services: StatusGroup = {
	id: "servicegroup",
	name: "Services",
	description: "Public F5 services",
	status: "operational",
	regional: false,
	members: [
		{ id: "dns", name: "DNS", description: "Resolves application domains", status: "operational", showcase: true },
		{ id: "cdn", name: "CDN", description: "F5 Distributed Cloud CDN", status: "operational" },
		{ id: "portal", name: "Portal", description: "", status: "operational" },
		{ id: "logs", name: "Logs", description: "", status: "operational" },
	],
};
const groups = [
	services,
	{ id: "europe", name: "Europe PoPs", description: "", status: "operational", regional: true, members: [] },
	{ id: "asia", name: "Asia PoPs", description: "", status: "operational", regional: true, members: [] },
	{ id: "oceania", name: "Oceania PoPs", description: "", status: "operational", regional: true, members: [] },
];
const report: CloudstatusReport = {
	type: "cloudstatus-briefing",
	operation: "briefing",
	query: "",
	warnings: [],
	briefing: {
		page: "F5",
		status: "All Systems Operational",
		indicator: "none",
		observedAt: "2026-12-25T12:00:00Z",
		pageUpdatedAt: "",
		source: `${F5_STATUSPAGE}/api/v2/summary.json`,
		groups,
		incidents: [],
		maintenance: [],
	},
};
const response = {
	components: { servicegroup: "<script>ignored HTML</script>" },
	timelines: {
		servicegroup: { component: { code: "servicegroup" }, days },
		dns: { component: { code: "dns" }, days },
		unrelated: { component: { code: "unrelated" }, days },
	},
	values: ["servicegroup", "dns"].map(component => ({ component, ninety: 99.99, sixty: 100, thirty: 100 })),
};

test("loads published 90-day and shorter uptime bands when Service Status is open", async () => {
	await initTheme(false, "unicode");
	const calls: string[] = [];
	const client = new StatuspageClient(undefined, {
		fetch: async input => {
			calls.push(String(input));
			return Response.json(response);
		},
	});
	const { promise, resolve } = Promise.withResolvers<void>();
	const card = new CloudstatusCardComponent("cloud", report, resolve, (groups, signal) =>
		client.uptime(groups, signal),
	);
	const expanded = new Set(["cloud:services"]);
	card.setExpandedRows(expanded);
	expect(
		card
			.render(126)
			.map(line => Bun.stripANSI(line))
			.join("\n"),
	).not.toContain("Europe PoPs · 0");
	expect(calls).toEqual([]);
	expanded.delete("cloud:services");
	card.setExpandedRows(expanded);
	await promise;
	expect(calls).toEqual([`${F5_STATUSPAGE}/uptime_showcase?components=servicegroup`]);
	const view = (width: number) => {
		const rendered = card.render(width);
		expect(rendered.every(line => visibleWidth(line) <= width)).toBe(true);
		return rendered.map(line => Bun.stripANSI(line)).join("\n");
	};
	expect(view(126)).toMatch(/90 days ago {2}─+ {2}99\.99% uptime {2}─+ {2}Today/);
	expect(view(78)).toMatch(/60 days ago {2}─+ {2}100% uptime {2}─+ {2}Today/);
	expect(view(44)).toContain("100% uptime · 30 days");
	const bands = view(24)
		.split("\n")
		.filter(line => line.includes("▮"));
	expect(bands).toHaveLength(2);
	expect(bands.join("").match(/▮/g)).toHaveLength(30);
	const publicView = view(126);
	expect(publicView).not.toContain("ignored HTML");
	expect(publicView).not.toMatch(/View historical uptime|Open public Statuspage|Source data/);
	expect(
		publicView
			.split("\n")
			.find(line => line.includes("90 days ago"))
			?.trimStart(),
	).toStartWith("90 days ago");
	expect(
		publicView
			.split("\n")
			.find(line => line.includes("Services ·"))
			?.trim(),
	).toBe(`${theme.nav.expand} Services · 4`);
	expanded.add("cloud:group:servicegroup");
	expanded.add("cloud:uptime:dns");
	expanded.add("cloud:uptime:dns:2026-10-01");
	expect(view(126)).not.toContain("Partial outage");
	expect(view(126)).not.toContain("A related incident");
	const affected = card.rowDisclosures.find(row => row.id === "cloud:uptime:dns:2026-10-01");
	expect(affected?.tooltip?.lines.map(line => line.text)).toContain("Partial outage · 6 min");
	expect(affected?.tooltip?.lines.at(-1)?.text).toBe("A related incident");
	expect(card.rowDisclosures.filter(row => row.selectionGroup === "cloud:uptime:dns")).toHaveLength(90);
	expect(view(44)).not.toContain("Partial outage");
	expect(calls).toHaveLength(1);
});

function calendarResponse(id: string, page: number) {
	const isGroup = id === "servicegroup";
	return {
		component: { id, start_date: isGroup ? null : "2026-10-02T00:00:00.000Z" },
		is_group: isGroup,
		months: Array.from({ length: 3 }, (_, index) => {
			const month = (page === 1 ? 9 : 6) + index;
			const start = new Date(Date.UTC(2026, month, 1));
			return {
				name: start.toLocaleString("en", { month: "long", timeZone: "UTC" }),
				year: 2026,
				uptime_percentage: index === 0 ? 0.99995 : 1,
				days: Array.from({ length: new Date(Date.UTC(2026, month + 1, 0)).getUTCDate() }, (_, day) => ({
					date: new Date(Date.UTC(2026, month, day + 1)).toISOString(),
					...(isGroup ? { mc: 0, pc: day === 0 ? 2 : 0 } : { m: day === 1 ? 360 : 0, p: 0 }),
					events: day === 1 ? [{ code: "incident123", name: "A related incident" }] : [],
				})),
			};
		}),
	};
}

test("loads and validates the published calendar for the selected component and window", async () => {
	const calls: string[] = [];
	const client = new StatuspageClient(undefined, {
		fetch: async input => {
			calls.push(String(input));
			return Response.json(calendarResponse("dns", 2));
		},
	});
	const result = await client.uptimeCalendar("dns", 2);
	expect(calls).toEqual([`${F5_STATUSPAGE}/uptime/dns?page=2`]);
	expect(result.months.map(month => month.start)).toEqual(["2026-07-01", "2026-08-01", "2026-09-01"]);
	expect(result.months[0]?.percentage).toBe(99.99);
	expect(result.months[0]?.days[0]?.missing).toBe(true);
	expect(result.months[0]?.days[1]).toMatchObject({
		date: "2026-07-02",
		major: 360,
		events: [{ name: "A related incident", code: "incident123" }],
	});
	await expect(client.uptimeCalendar("servicegroup", 2)).rejects.toThrow("invalid uptime calendar data");
	await expect(client.uptimeCalendar("../dns", 1)).rejects.toThrow("Invalid F5 uptime calendar selection");
	await expect(client.uptimeCalendar("dns", 41)).rejects.toThrow("Invalid F5 uptime calendar selection");
	expect(calls).toHaveLength(2);
});

test("opens the inline calendar, browses quarters and components, and inspects daily uptime", async () => {
	await initTheme(false, "unicode");
	const terminal = new VirtualTerminal(120, 40);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "calendar",
		() => "Ctrl+O",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const calls: [string, number][] = [];
	const client = new StatuspageClient(undefined, {
		fetch: async input => {
			const url = new URL(String(input));
			const id = url.pathname.split("/").at(-1)!;
			const page = Number(url.searchParams.get("page") ?? "1");
			calls.push([id, page]);
			return Response.json(calendarResponse(id, page));
		},
	});
	const card = new CloudstatusCardComponent(
		"cloud",
		{
			...report,
			briefing: {
				...report.briefing!,
				groups: groups.map(group =>
					group.id === services.id
						? {
								...group,
								members: [
									...group.members,
									{
										id: "zc2nqn005v06",
										name: "App Stack",
										description: "",
										status: "operational",
										showcase: true,
									},
								],
							}
						: group,
				),
			},
		},
		() => ui.requestRender(),
		async () => ({}),
		(id, page, signal) => client.uptimeCalendar(id, page, signal),
	);
	ui.addChild(viewport);
	ui.setInlineViewport(viewport, () => true);
	ui.addInputListener(data => {
		if (!viewport.navigate(data, true)) return;
		ui.requestRender();
		return { consume: true };
	});
	viewport.addChild(card);
	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return terminal.flushAndGetViewport();
	};
	const clickText = async (text: string) => {
		const lines = await snapshot();
		const row = lines.findIndex(line => line.trimEnd().includes(text));
		expect(row).toBeGreaterThanOrEqual(0);
		const col = lines[row]!.indexOf(text);
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;${col + 1};${row + 1}${suffix}`);
	};
	const waitFor = async (text: string) => {
		for (let i = 0; i < 15; i++) {
			const view = (await snapshot()).join("\n");
			if (view.includes(text)) return view;
		}
		throw new Error(`Calendar did not render ${text}`);
	};
	ui.start();
	try {
		const before = (await snapshot()).join("\n");
		expect(before).not.toContain("October 2026");
		expect(calls).toEqual([]);
		await clickText("Uptime");
		const wide = await waitFor("October 2026");
		expect(wide).toContain("Services · 4");
		expect(wide).not.toContain("Services · 5");
		expect(wide).toMatch(/October 2026 · 99\.99% +November 2026 · 100% +December 2026 · 100%/);
		const toolbar = wide.split("\n").find(line => / Services {3,}< Older - Newer >$/.test(line));
		expect(toolbar).toBeDefined();
		const lastMonth = wide.split("\n").find(line => line.includes("December 2026 ·"));
		expect(visibleWidth(toolbar!)).toBe(visibleWidth(lastMonth!));
		expect(wide).not.toContain("Oct 2026 – Dec 2026");
		const first = card.rowDisclosures.find(row => row.id.endsWith("servicegroup:1:2026-10-01"));
		const chart = (await snapshot()).findIndex(line => line.includes("▆▆ ▆▆"));
		expect(first).toBeDefined();
		const rendered = card.render(120);
		expect(rendered[first!.row]).toContain(theme.fg("warning", "▆▆"));
		expect(rendered[first!.row]).toContain(theme.fg("success", "▆▆"));
		const transcript = viewport.render(120);
		expect(transcript.at(-2)).toContain("▆▆");
		expect(transcript.at(-1)).toBe("");
		expect(chart).toBeGreaterThanOrEqual(0);
		terminal.sendInput(`\x1b[<35;${first!.start + 1};${chart + 1}M`);
		expect(await waitFor("Partial outage · 2 components")).toContain("1 Oct 2026");
		const healthy = card.rowDisclosures.find(row => row.id.endsWith("servicegroup:1:2026-10-02"));
		expect(healthy).toBeDefined();
		terminal.sendInput(`\x1b[<35;${healthy!.start + 1};${chart + 1}M`);
		expect((await snapshot()).join("\n")).toBe(wide);
		await clickText("< Older");
		expect(await waitFor("July 2026")).toContain("September 2026");

		const closed = await snapshot();
		const selectorRow = closed.findIndex(line => / Services {3,}< Older - Newer >$/.test(line));
		const calendarRow = closed.findIndex(line => line.includes("September 2026 ·"));
		expect(selectorRow).toBeGreaterThanOrEqual(0);
		expect(calendarRow).toBeGreaterThan(selectorRow);
		expect(visibleWidth(closed[selectorRow]!.trimEnd())).toBe(visibleWidth(closed[calendarRow]!.trimEnd()));
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;3;${selectorRow + 1}${suffix}`);
		const open = await waitFor("All Services");
		expect(open).toContain("DNS");
		expect(open.split("\n").findIndex(line => line.includes("September 2026 ·"))).toBe(calendarRow);
		const selector = card.rowDisclosures.find(control => control.id === "cloud:calendar:component");
		expect(selector?.selector?.items.map(item => item.value)).toEqual(["servicegroup", "dns"]);
		terminal.sendInput("\x1b");
		const dismissed = await snapshot();
		expect(dismissed.join("\n")).not.toContain("All Services");
		expect(dismissed.findIndex(line => line.includes("September 2026 ·"))).toBe(calendarRow);
		terminal.sendInput("\r");
		const reopened = await waitFor("All Services");
		const menuRow = reopened.split("\n").findIndex(line => line.includes("All Services"));
		terminal.sendInput(`\x1b[<65;8;${menuRow + 1}M`);
		await waitFor(`${getSymbolTheme().cursor} DNS`);
		terminal.sendInput("\x1b[A");
		await waitFor(`${getSymbolTheme().cursor} All Services`);
		terminal.sendInput("\r");
		expect((await snapshot()).join("\n")).not.toContain("All Services");
		terminal.sendInput("\r");
		await waitFor("All Services");
		await clickText("DNS");
		expect(await waitFor("July 2026")).not.toContain("All Services");
		await clickText("Newer >");
		await waitFor("October 2026");
		expect(calls).toEqual([
			["servicegroup", 1],
			["servicegroup", 2],
			["dns", 2],
			["dns", 1],
		]);
		expect(card.rowDisclosures.some(control => control.id === "cloud:calendar:page:-1")).toBe(false);
		terminal.sendInput("\r");
		terminal.sendInput("\x1b[D");
		expect(await waitFor("30 Dec 2026")).toContain("No downtime recorded on this day.");
		terminal.sendInput("\x1b");
		expect((await snapshot()).join("\n")).not.toContain("30 Dec 2026");
		const narrow = card.render(34).map(line => Bun.stripANSI(line));
		expect(narrow.every(line => visibleWidth(line) <= 34)).toBe(true);
		const narrowToolbar = narrow.find(line => / DNS {3,}< Older - Newer >$/.test(line));
		expect(narrowToolbar).toBeDefined();
		expect(visibleWidth(narrowToolbar!)).toBeLessThan(34);
		expect(narrow.findIndex(line => line.includes("November 2026"))).toBeGreaterThan(
			narrow.findIndex(line => line.includes("October 2026")),
		);
	} finally {
		ui.stop();
		card.unmount();
	}
});

test("opens Service Status initially and toggles it with the keyboard without a model", async () => {
	await initTheme(false);
	const viewport = new TranscriptViewport(
		() => "test",
		() => "Ctrl+O",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender() {},
		},
	);
	const card = new CloudstatusCardComponent(
		"cloud",
		report,
		() => {},
		async () => ({}),
	);
	viewport.addChild(card);
	const render = () =>
		viewport
			.render(70)
			.map(line => Bun.stripANSI(line))
			.join("\n");
	expect(render()).toContain("Services · 4");
	expect(card.rowDisclosures[0]?.id).toBe("cloud:services");
	expect(viewport.focusActivity()).toBe(true);
	for (let row = 1; row < card.rowDisclosures.length; row++) {
		expect(viewport.navigate("\x1b[A", true)).toBe(true);
	}
	expect(viewport.navigate("\r", true)).toBe(true);
	expect(render()).not.toContain("Services · 4");
	expect(viewport.navigate("\r", true)).toBe(true);
	const expanded = render();
	expect(expanded).toContain("Europe PoPs · 0");
	expect(expanded).not.toContain("DNS service");
	expect(expanded).toContain("Current Incidents · None reported");
	expect(card.rowDisclosures.some(control => control.id === "cloud:incidents")).toBe(false);
	card.unmount();
});

test.each([42, 74])("leaves one blank line around the Cloudstatus summary at %i columns", async width => {
	await initTheme(false);
	await Settings.init({ inMemory: true, cwd: process.cwd() });
	const ui = new TUI(new VirtualTerminal(width, 40));
	const viewport = new TranscriptViewport(
		() => "spacing",
		() => "Ctrl+O",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender() {},
		},
	);
	const card = new CloudstatusCardComponent(
		"cloud",
		report,
		() => {},
		async () => ({}),
	);
	const { text } = await summarizeCloudstatusEvidence(
		{
			coverage: [],
			findings: [
				{
					id: "notice:capacity",
					topic: "change",
					status: "Operational change",
					title: "Capacity expansion",
					scope: "Regional Edges",
					source: F5_STATUSPAGE,
					excerpt: { id: "action", text: "Update the allowlist before midnight UTC." },
				},
			],
		},
		new AbortController().signal,
	);
	const summary = new AssistantMessageComponent({
		...assistantMsg(text),
		preparedAnswerFor: "xcsh_cloudstatus",
	});
	const render = () => viewport.render(width).map(line => Bun.stripANSI(line).trim());
	viewport.addChild(card);
	try {
		const cardRows = render();
		expect(cardRows.at(-2)).toContain("Uptime");
		expect(cardRows.at(-1)).toBe("");
		viewport.addChild(createTextGutter(ui, summary));
		const rows = render();
		const uptime = rows.findIndex(row => row.includes("Uptime") && !row.includes("uptime"));
		expect(rows[uptime + 1]).toBe("");
		expect(rows[uptime + 2]).toContain("Capacity expansion");
		expect(rows[uptime + 3]).toContain("Operational change");
		const scope = rows.indexOf("Regional Edges", uptime + 3);
		expect(scope).toBeGreaterThan(uptime + 3);
		expect(rows[scope + 1]).toMatch(/^[-–] Update the allowlist/);
		expect(rows.at(-2)).toContain("UTC.");
		expect(rows.at(-1)).toBe("");
	} finally {
		card.unmount();
	}
});

test("mouse expands only the selected Cloudstatus group", async () => {
	await initTheme(false);
	const terminal = new VirtualTerminal(78, 26);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "mouse",
		() => "Ctrl+O",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const card = new CloudstatusCardComponent(
		"cloud",
		report,
		() => ui.requestRender(),
		async () => ({}),
	);
	ui.addChild(viewport);
	ui.setInlineViewport(viewport, () => true);
	viewport.addChild(card);
	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return terminal.flushAndGetViewport();
	};
	const click = (row: number, col: number) => {
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;${col + 1};${row + 1}${suffix}`);
	};
	ui.start();
	try {
		const initial = await snapshot();
		const service = initial.findIndex(line => line.includes("Service Status"));
		expect(service).toBeGreaterThanOrEqual(0);
		expect(initial.join("\n")).toContain("Services ·");
		click(service, 0);
		expect((await snapshot()).join("\n")).not.toContain("Services ·");
		click(service, 0);
		const expanded = await snapshot();
		const group = expanded.findIndex(line => line.includes("Services ·"));
		expect(group).toBeGreaterThanOrEqual(0);
		click(group, 2);
		const details = (await snapshot()).join("\n");
		expect(details).not.toContain("Public F5 services");
		expect(details).toContain("DNS");
		expect(details).toContain("CDN");
		expect(details).not.toContain("Resolves application domains");
		const dns = (await snapshot()).findIndex(line => line.includes("DNS (?)"));
		expect(dns).toBeGreaterThanOrEqual(0);
		const col = (await snapshot())[dns]!.indexOf("(?)");
		const before = (await snapshot())[dns];
		terminal.sendInput(`\x1b[<35;${col + 1};${dns + 1}M`);
		const popover = await snapshot();
		expect(popover.join("\n")).toContain("Resolves application domains");
		expect(popover[dns]).toBe(before);
		terminal.sendInput(`\x1b[<35;1;${dns + 1}M`);
		expect((await snapshot()).join("\n")).not.toContain("Resolves application domains");
		expect(viewport.focusActivity()).toBe(true);
		expect(viewport.navigate("\x1b[A", true)).toBe(true);
		expect(viewport.navigate("\r", true)).toBe(true);
		ui.requestRender();
		expect((await snapshot()).join("\n")).toContain("Resolves application domains");
		expect(viewport.navigate("\x1b", true)).toBe(true);
		ui.requestRender();
		expect((await snapshot()).join("\n")).not.toContain("Resolves application domains");
		expect(details).not.toContain("F5 Distributed Cloud CDN");
		expect(details).toContain("Scheduled Maintenance · None reported");
	} finally {
		ui.stop();
		card.unmount();
	}
});

test("keeps public PoP names and adds authenticated metadata to normalized status rows", async () => {
	await initTheme(false, "unicode");
	const northAmerica: StatusGroup = {
		id: "northamerica",
		name: "North America PoPs",
		description: "",
		status: "operational",
		regional: true,
		members: [
			{
				id: "ashburn",
				name: "Ashburn (dc12), VA, United States",
				description: "dc12 Ashburn Edge PoP",
				status: "operational",
			},
			{ id: "toronto", name: "Toronto, Canada", description: "Toronto, Canada Edge PoP", status: "operational" },
			{ id: "ashburn2", name: "Ashburn (b-dc12), VA, United States", description: "", status: "operational" },
			{ id: "miami", name: "Miami, FL, United States (Network)", description: "", status: "operational" },
		],
	};
	const view: CloudstatusReport = {
		...report,
		briefing: {
			...report.briefing!,
			groups: [
				northAmerica,
				{
					...groups[3]!,
					members: [{ id: "sydney", name: "Sydney, Australia", description: "", status: "operational" }],
				},
			],
		},
		enrichment: {
			unmatched: [],
			matched: {
				ashburn: { name: "dc12-ash", state: "ONLINE", latitude: 39, longitude: -77 },
				toronto: { name: "tr2-tor" },
			},
		},
	};
	const card = new CloudstatusCardComponent(
		"cloud",
		view,
		() => {},
		async () => ({}),
	);
	const expanded = new Set<string>();
	card.setExpandedRows(expanded);
	const lines = () =>
		card
			.render(112)
			.map(line => Bun.stripANSI(line))
			.join("\n");
	const collapsed = lines();
	expect(collapsed).toContain("North America PoPs · 4");
	expect(collapsed).toContain("Oceania PoPs · 1");
	expect(collapsed).not.toContain("Observed ");
	expect(collapsed).not.toContain("Toronto");
	expect(collapsed).not.toContain("Sydney");
	expect(card.rowDisclosures.some(control => control.id === "cloud:group:northamerica")).toBe(true);
	expect(card.rowDisclosures.some(control => control.id === "cloud:group:oceania")).toBe(true);
	expanded.add("cloud:group:northamerica");
	card.setExpandedRows(expanded);
	const authenticated = lines();
	expect(authenticated).toContain("North America PoPs · 4\n    Canada, Toronto, tr2-tor");
	expect(authenticated).toContain("    United States, VA, Ashburn, dc12-ash (?)");
	expect(authenticated).toContain("    Ashburn (b-dc12), VA, United States");
	expect(authenticated).not.toContain("39, -77 · Site state ONLINE");
	expect(
		card.rowDisclosures.find(control => control.id === "cloud:info:component:ashburn")?.tooltip?.lines[0]?.text,
	).toContain("39, -77 · Site state ONLINE");
	const rows = card.render(112);
	expect(rows.some(line => line.includes("Regional Edge map"))).toBe(false);
	expect(rows.every(line => visibleWidth(line) <= 112)).toBe(true);
	expect(rows.find(line => line.includes("Miami, FL, United States (Network)"))).toContain(
		theme.fg("muted", "Miami, FL, United States (Network)"),
	);
	expect(authenticated.indexOf("North America")).toBeLessThan(authenticated.indexOf("Oceania"));
	expect(authenticated).not.toContain("Sydney, Australia");
	expect(authenticated).not.toContain("Toronto, Canada Edge PoP");
	expect(card.rowDisclosures.some(control => control.id === "cloud:component:toronto")).toBe(false);
	expect(card.rowDisclosures.some(control => control.id === "cloud:component:ashburn")).toBe(false);
	expect(lines()).not.toContain("dc12 Ashburn Edge PoP");
	expanded.add("cloud:group:oceania");
	expanded.delete("cloud:group:northamerica");
	expect(lines()).toContain("Sydney, Australia");
	expect(lines()).not.toContain("Toronto");
	expanded.add("cloud:group:northamerica");
	card.report = { ...view, enrichment: undefined };
	const publicRows = lines();
	expect(publicRows).not.toContain("Regional Edge map");
	expect(publicRows).toContain("North America PoPs · 4\n    Ashburn (dc12), VA, United States\n    Toronto, Canada");
	expect(publicRows).not.toContain("tr2-tor");
	card.unmount();
});

const tokyo = { id: "tokyo", name: "Tokyo, Japan", status: "operational", description: "" };
const phoenix = { id: "phoenix", name: "Phoenix, AZ, United States", status: "operational", description: "" };
const regionalReport: CloudstatusReport = {
	...report,
	operation: "components",
	briefing: {
		...report.briefing!,
		groups: [
			services,
			{ ...services, id: "support", name: "Support" },
			{ ...groups[2]!, members: [tokyo] },
			{
				id: "na",
				name: "North America PoPs",
				description: "",
				status: "operational",
				regional: true,
				members: [phoenix],
			},
		],
	},
	enrichment: {
		matched: {
			tokyo: { name: "ty8-tky", latitude: 35.67, longitude: 139.65 },
			phoenix: { name: "phx1-phx", latitude: 33.45, longitude: -112.07 },
		},
		unmatched: [],
	},
};

test("colors the disclosure and title only for affected service and PoP groups", async () => {
	await initTheme(false, "unicode");
	const card = new CloudstatusCardComponent(
		"cloud",
		{
			...regionalReport,
			briefing: {
				...regionalReport.briefing!,
				groups: regionalReport.briefing!.groups.map(group => {
					if (group.id === "asia") return { ...group, status: "partial_outage" };
					if (group.id === "servicegroup") {
						const [dns, ...other] = group.members;
						return { ...group, members: [{ ...dns!, status: "degraded_performance" }, ...other] };
					}
					return group;
				}),
			},
		},
		() => {},
	);
	for (const width of [36, 120]) {
		const rows = card.render(width);
		expect(rows.find(line => line.includes("Asia PoPs"))?.trimStart()).toBe(
			theme.fg("error", `${theme.nav.expand} Asia PoPs · 1`),
		);
		expect(rows.find(line => line.includes("Services ·"))?.trimStart()).toBe(
			theme.fg("error", `${theme.nav.expand} Services · 1 of 4 affected`),
		);
		expect(rows.find(line => line.includes("North America PoPs"))?.trimStart()).toBe(
			theme.fg("text", `${theme.nav.expand} North America PoPs · 1`),
		);
		expect(rows.filter(line => line.includes("Operational"))).toHaveLength(1);
	}
	card.unmount();
});

test("opens and closes individual PoP groups inline with mouse and keyboard", async () => {
	await initTheme(false, "unicode");
	const terminal = new VirtualTerminal(100, 24);
	const ui = new TUI(terminal);
	const viewport = new TranscriptViewport(
		() => "cloud",
		() => "F4",
		{
			copyOnRelease: false,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
		},
	);
	const card = new CloudstatusCardComponent(
		"cloud",
		regionalReport,
		() => ui.requestRender(),
		async () => ({}),
	);
	ui.addChild(viewport);
	ui.setInlineViewport(viewport, () => true);
	viewport.addChild(card);
	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return await terminal.flushAndGetViewport();
	};
	const clickAsia = async () => {
		const row = (await snapshot()).findIndex(line => line.includes("Asia PoPs · 1"));
		expect(row).toBeGreaterThanOrEqual(0);
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;3;${row + 1}${suffix}`);
	};
	ui.start();
	try {
		const initial = (await snapshot()).join("\n");
		expect(initial).toContain("Asia PoPs · 1");
		expect(initial).toContain("North America PoPs · 1");
		expect(initial).not.toContain("Tokyo");
		expect(initial).not.toContain("Phoenix");
		expect(initial).not.toContain("Open map");
		const asia = (await snapshot()).findIndex(line => line.includes("Asia PoPs · 1"));
		expect(asia).toBeGreaterThanOrEqual(0);
		terminal.sendInput(`[<35;3;${asia + 1}M`);
		await snapshot();
		expect(terminal.isInverse(asia, 2)).toBe(false);
		await clickAsia();
		expect((await snapshot()).join("\n")).toContain("Japan, Tokyo, ty8-tky");
		expect((await snapshot()).join("\n")).not.toContain("Phoenix");
		expect(viewport.focusActivity()).toBe(true);
		expect(viewport.navigate("\x1b[A", true)).toBe(true);
		expect(viewport.navigate("\r", true)).toBe(true);
		ui.requestRender();
		expect((await snapshot()).join("\n")).toContain("Phoenix, phx1-phx");
		await clickAsia();
		const remaining = (await snapshot()).join("\n");
		expect(remaining).not.toContain("Tokyo");
		expect(remaining).toContain("Phoenix, phx1-phx");
	} finally {
		ui.stop();
		card.unmount();
	}
});

test("zooms the standalone Map for a filtered site selection", async () => {
	await initTheme(false, "unicode");
	let reducedMotion = false;
	let renders = 0;
	const requestRender = () => {
		renders++;
	};
	let mapPanel: RegionalEdgePanel | undefined;
	const closeMap = () => {
		mapPanel?.dispose();
		mapPanel = undefined;
	};
	const click = (row: number, col: number) => {
		expect(row).toBeGreaterThanOrEqual(0);
		for (const suffix of ["M", "m"]) {
			const event = parseSgrMouse(`\x1b[<0;${col + 1};${row + 1}${suffix}`)!;
			mapPanel!.routeMouse(event, event.row, event.col);
		}
	};
	const dropdown = () => {
		click(
			map().findIndex(line => line.includes("Regional Edges ▾")),
			5,
		);
		return map();
	};
	const selectNext = (key: string) => {
		dropdown();
		mapPanel!.handleInput(key);
		mapPanel!.handleInput("\r");
	};
	const map = () => mapPanel?.render(120).map(line => Bun.stripANSI(line)) ?? [];
	try {
		const data = selectRegionalEdges(
			regionalReport.briefing!.groups.filter(group => group.regional),
			regionalReport.enrichment!.matched,
			{ componentIds: ["tokyo", "phoenix"] },
		);
		mapPanel = new RegionalEdgePanel(
			new RegionalEdgeExplorer({
				data: () => data,
				mapStyle: () => "braille",
				reducedMotion: () => reducedMotion,
				requestRender,
			}),
			() => 42,
			closeMap,
		);
		const original = map();
		expect(original[0]).toContain("World · ● 2 API sites");
		const initialList = dropdown();
		expect(initialList.some(line => line.includes("Tokyo, ty8-tky"))).toBe(true);
		expect(initialList.some(line => line.includes("Dallas"))).toBe(false);
		mapPanel!.handleInput("\x1b[B");
		mapPanel!.handleInput("\r");
		expect(map()[0]).toContain("Asia");
		expect(map().slice(1)).toEqual(original.slice(1));
		await Bun.sleep(180);
		const intermediate = map();
		expect(intermediate.slice(1)).not.toEqual(original.slice(1));
		await Bun.sleep(300);
		const region = map();
		expect(region[0]).toContain("Asia · ● 1 API site");
		expect(intermediate).toHaveLength(original.length);
		expect(region).toHaveLength(original.length);
		expect(region.slice(1)).not.toEqual(intermediate.slice(1));

		selectNext("\x1b[A");
		const returnDeadline = Date.now() + 1600;
		let restored = map();
		while (
			Date.now() < returnDeadline &&
			(restored.length !== original.length || restored.some((line, row) => line !== original[row]))
		) {
			await Bun.sleep(20);
			restored = map();
		}
		expect(restored).toEqual(original);

		reducedMotion = true;
		const select = (title: string) =>
			click(
				dropdown().findIndex(line => line.includes(title)),
				6,
			);
		select("Japan");
		const country = map();
		expect(country[0]).toContain("Japan · ● 1 API site");
		expect(country.slice(1)).not.toEqual(region.slice(1));
		select("Tokyo, ty8-tky");
		const metro = map();
		expect(metro[0]).toContain("Japan · Tokyo (mainland) · ● 1 API site");
		expect(country).toHaveLength(original.length);
		expect(metro).toHaveLength(original.length);
		expect(metro.slice(1)).not.toEqual(country.slice(1));

		reducedMotion = false;
		selectNext("\x1b[A");
		const rows = map();
		const bar = rows.findIndex(line => line.includes("Regional Edges"));
		click(bar, rows[bar]!.indexOf("Close"));
		const afterClose = renders;
		await Bun.sleep(100);
		expect(renders).toBe(afterClose);
		expect(map()).toEqual([]);
	} finally {
		closeMap();
	}
});

test("shades the quadrant coastline and keeps the same cropped map in ASCII terminals", async () => {
	const sites = [
		{ name: "sao-paulo", latitude: -23.55, longitude: -46.63 },
		{ name: "antarctica", latitude: -75, longitude: 101 },
	];
	await initTheme(false, "unicode");
	const [legend, ...land] = renderRegionalEdgeMap(sites, 108, "quadrants");
	expect(Bun.stripANSI(legend!)).toContain("● 1 API site");
	expect(land.join("\n")).toMatch(/[▘▝▖▗]/u);
	expect(new Set(land.join("\n").match(/\x1b\[48;(?:2|5);[\d;]+m/g)).size).toBeGreaterThan(2);
	expect(land.join("\n").match(/●/g)).toHaveLength(1);
	expect(land.every(line => visibleWidth(line) <= 108)).toBe(true);

	await initTheme(false, "ascii");
	const [asciiLegend, ...asciiLand] = renderRegionalEdgeMap(sites, 38, "braille");
	expect(Bun.stripANSI(asciiLegend!)).toContain("o 1 API site");
	expect(asciiLand.map(line => Bun.stripANSI(line)).every(line => /^[ .:+#o]*$/.test(line))).toBe(true);
	expect(asciiLand.join("\n").match(/o/g)).toHaveLength(1);
});

function worldMapDot(longitude: number, latitude: number, columns: number, rows: number) {
	const { widthPx, heightPx } = getCellDimensions();
	const [west, south, east, north] = fitNorthAnchoredFrame(worldBounds(), (columns * widthPx) / (rows * heightPx));
	const top = projectLatitude(north);
	return [
		Math.floor(((longitude - west) / (east - west)) * columns * 2),
		Math.floor(((top - projectLatitude(latitude)) / (top - projectLatitude(south))) * rows * 4),
	] as const;
}

function worldMapCell(map: readonly string[], latitude: number, longitude: number) {
	const [x, y] = worldMapDot(longitude, latitude, visibleWidth(map[0]!), map.length);
	return truecolorCell(map[Math.floor(y / 4)]!, Math.floor(x / 2));
}

test("maps latitude with spherical Mercator and gives both canvas axes the same scale", () => {
	expect(projectLatitude(0)).toBe(0);
	expect(projectLatitude(45)).toBeCloseTo(50.4989867, 6);
	expect(projectLatitude(-60)).toBeCloseTo(-75.4561293, 6);
	expect(unprojectLatitude(99.4319645)).toBeCloseTo(70, 6);
	expect(Number.isFinite(projectLatitude(90))).toBe(true);

	const aspect = mapAspect;
	expect(aspect).toBe(16 / 9);
	const world = fitNorthAnchoredFrame(worldBounds(), aspect);
	expect(world[0]).toBeCloseTo(-133, 8);
	expect(world[1]).toBeCloseTo(-64.537935, 6);
	expect(world[2]).toBeCloseTo(160, 8);
	expect(world[3]).toBe(62);
	expect(360 / (world[2] - world[0])).toBeCloseTo(1.229, 3);
	const zoom = fitMercatorFrame([5.5, 34.5, 19.5, 48], aspect, false);
	expect(zoom[0]).toBeLessThan(5.5);
	expect(zoom[2]).toBeGreaterThan(19.5);
	for (const [west, south, east, north] of [world, zoom]) {
		expect((east - west) / (projectLatitude(north) - projectLatitude(south))).toBeCloseTo(aspect, 9);
	}
});

test("keeps all four world crop landmarks when terminal cell rounding changes the aspect", () => {
	for (const aspect of [1.63, mapAspect, 2.03]) {
		const [west, south, east, north] = fitNorthAnchoredFrame(worldBounds(), aspect);
		expect(west).toBeLessThan(-131.65); // Ketchikan
		expect(south).toBeLessThan(-43.65); // Tasmania's south coast
		expect(east).toBeGreaterThan(158.4); // Yelizovo
		expect(north).toBe(62); // Tampere at 61.5° N
	}
});

test("widens the world frame for a PoP beyond the default crop", async () => {
	await initTheme(false, "unicode");
	const sites = [
		{ name: "Phoenix", latitude: 33.45, longitude: -112.07 },
		{ name: "Christchurch", latitude: -43.53, longitude: 172.63 },
	];
	const [world] = renderRegionalEdgeMap(sites, 108, "braille");
	expect(Bun.stripANSI(world!)).toContain("● 2 API sites");
});

test("projects boundary paths at their Mercator row", () => {
	const water: Parameters<typeof projectBoundaries>[0] = [
		{
			layer: {
				id: "test",
				kind: "waterways",
				paths: [
					[0, 45, 10, 45, 0, 45, 10, 45],
					[4, 45, 4.02, 45, 4, 45, 4.02, 45],
				],
			},
			opacity: 1,
		},
	];
	const bounds = [0, 0, 10, 60] as const;
	const [line] = projectBoundaries(water, bounds, 10, 75.4561293);
	const [moving] = projectBoundaries(water, bounds, 10, 75.4561293, true);
	expect(line!.segments).toHaveLength(2);
	expect(line!.color).toEqual([4, 13, 32]);
	expect(moving!.segments).toEqual([line!.segments[0]!]);
	const [left, y, right, endY] = line!.segments[0]!;
	expect([left, right]).toEqual([0, 10]);
	expect(y).toBeCloseTo(24.9571426, 6);
	expect(endY).toBe(y);
});

test("scales late from World into a region or metro and scales early on the return", () => {
	const world: MapBounds = [-140, -50, 155, 62];
	const region: MapBounds = [-134, 14, -56, 55];
	const metro: MapBounds = [-74.1, 45.25, -73.1, 45.75];
	const duration = 1200;
	const spans = ([west, south, east, north]: MapBounds) => [
		east - west,
		projectLatitude(north) - projectLatitude(south),
	];
	const projectedCenter = ([west, south, east, north]: MapBounds) => [
		(west + east) / 2,
		(projectLatitude(south) + projectLatitude(north)) / 2,
	];
	const worldSpans = spans(world);
	const worldCenter = projectedCenter(world);

	for (const target of [region, metro]) {
		const targetSpans = spans(target);
		const targetCenter = projectedCenter(target);
		const zoomIn = interpolateCamera(world, target, 600, duration);
		const zoomOut = interpolateCamera(target, world, 600, duration);
		const outSpans = spans(zoomOut);

		for (const [axis, midSpan] of spans(zoomIn).entries()) {
			const broad = worldSpans[axis]!;
			const narrow = targetSpans[axis]!;
			expect(Math.log(midSpan / broad) / Math.log(narrow / broad)).toBeCloseTo(0.25, 8);
			expect(Math.log(outSpans[axis]! / narrow) / Math.log(broad / narrow)).toBeCloseTo(0.75, 8);
		}
		for (const [axis, center] of projectedCenter(zoomIn).entries()) {
			expect(center).toBeCloseTo((worldCenter[axis]! + targetCenter[axis]!) / 2, 8);
		}
		for (const elapsed of [300, 600, 900]) {
			const inward = interpolateCamera(world, target, elapsed, duration);
			const outward = interpolateCamera(target, world, duration - elapsed, duration);
			for (const [edge, coordinate] of inward.entries()) {
				expect(coordinate).toBeCloseTo(outward[edge]!, 8);
			}
		}
		expect(interpolateCamera(world, target, 0, duration)).toBe(world);
		expect(interpolateCamera(world, target, duration, duration)).toBe(target);
		expect(interpolateCamera(target, world, 0, duration)).toBe(target);
		expect(interpolateCamera(target, world, duration, duration)).toBe(world);
	}
	const panned = interpolateCamera(world, [-150, world[1], 145, world[3]], 600, duration);
	expect(panned[0]).toBeCloseTo(-145, 8);
	expect(panned[2]).toBeCloseTo(150, 8);
	expect(panned[1]).toBeCloseTo(world[1], 8);
	expect(panned[3]).toBeCloseTo(world[3], 8);
});

test("moves the center toward a metro before tightening the view and retraces it on the return", () => {
	const world: MapBounds = [-140, -50, 155, 62];
	const metro: MapBounds = [-74.1, 45.25, -73.1, 45.75];
	const duration = 1500;
	const fromCenterX = (world[0] + world[2]) / 2;
	const toCenterX = (metro[0] + metro[2]) / 2;
	const fromCenterY = (projectLatitude(world[1]) + projectLatitude(world[3])) / 2;
	const toCenterY = (projectLatitude(metro[1]) + projectLatitude(metro[3])) / 2;
	const midpoint = interpolateCamera(world, metro, 750, duration, true);

	expect((midpoint[0] + midpoint[2]) / 2).toBeCloseTo(fromCenterX * 0.25 + toCenterX * 0.75, 8);
	expect((projectLatitude(midpoint[1]) + projectLatitude(midpoint[3])) / 2).toBeCloseTo(
		fromCenterY * 0.25 + toCenterY * 0.75,
		8,
	);
	const width = world[2] - world[0];
	expect(Math.log((midpoint[2] - midpoint[0]) / width) / Math.log((metro[2] - metro[0]) / width)).toBeCloseTo(0.25, 8);
	for (const elapsed of [375, 750, 1125]) {
		const inward = interpolateCamera(world, metro, elapsed, duration, true);
		const outward = interpolateCamera(metro, world, duration - elapsed, duration, true);
		for (const [edge, coordinate] of inward.entries()) expect(coordinate).toBeCloseTo(outward[edge]!, 8);
	}
});

test("blends pan and scale through the same fitted views in both directions", () => {
	const world: MapBounds = [-150, -50, 145, 62];
	const continent: MapBounds = [-134, 15, -51, 56];
	const country: MapBounds = [-83, 41, -70, 49];
	const metro: MapBounds = [-74.1, 45.25, -73.1, 45.75];
	const legs = [
		{ from: world, to: continent, duration: 1200, metroReframe: false },
		{ from: continent, to: country, duration: 1200, metroReframe: false },
		{ from: country, to: metro, duration: 1500, metroReframe: true },
	] as const;
	const reverse = (leg: CameraLeg) => ({ ...leg, from: leg.to, to: leg.from });
	const toward = createCameraPath(legs);
	const away = createCameraPath([reverse(legs[2]), reverse(legs[1]), reverse(legs[0])]);
	const coordinates = ([west, south, east, north]: MapBounds) => [
		(west + east) / 2,
		(projectLatitude(south) + projectLatitude(north)) / 2,
		Math.log(east - west),
		Math.log(projectLatitude(north) - projectLatitude(south)),
	];

	expect(toward(0)).toBe(world);
	expect(toward(1200)).toBe(continent);
	expect(toward(2400)).toBe(country);
	expect(toward(3900)).toBe(metro);
	expect(toward(3150)).toEqual(interpolateCamera(country, metro, 750, 1500, true));

	for (const seam of [1200, 2400]) {
		const step = 0.1;
		const earlier = coordinates(toward(seam - 2 * step));
		const before = coordinates(toward(seam - step));
		const at = coordinates(toward(seam));
		const after = coordinates(toward(seam + step));
		const later = coordinates(toward(seam + 2 * step));
		for (const [axis, value] of at.entries()) {
			expect((after[axis]! - value) / step).toBeCloseTo((value - before[axis]!) / step, 4);
			expect((value - 2 * before[axis]! + earlier[axis]!) / step ** 2).toBeCloseTo(0, 5);
			expect((later[axis]! - 2 * after[axis]! + value) / step ** 2).toBeCloseTo(0, 5);
		}
		expect((after[2]! - at[2]!) / step).toBeLessThan(-0.00005);
		expect((after[3]! - at[3]!) / step).toBeLessThan(-0.00005);
	}

	let start = 0;
	for (const leg of legs) {
		const from = coordinates(leg.from);
		const to = coordinates(leg.to);
		for (let elapsed = start; elapsed <= start + leg.duration; elapsed += 50) {
			const value = toward(elapsed);
			for (const [axis, coordinate] of coordinates(value).entries()) {
				expect(coordinate).toBeGreaterThanOrEqual(Math.min(from[axis]!, to[axis]!) - 1e-8);
				expect(coordinate).toBeLessThanOrEqual(Math.max(from[axis]!, to[axis]!) + 1e-8);
			}
			for (const [edge, coordinate] of value.entries()) {
				expect(coordinate).toBeCloseTo(away(3900 - elapsed)[edge]!, 8);
			}
		}
		start += leg.duration;
	}
});

test("fades between water detail layers without switching at visible opacity", () => {
	const raster = { bounds: [0, 0, 1, 1] as const, width: 1, spans: [[0, 1]] };
	const country = { id: "country", raster };
	const metro = { id: "metro", raster };
	const previous = { data: country, opacity: 0.8 };

	expect(transitionWaterFrame(previous, metro, 0)).toEqual(previous);
	expect(transitionWaterFrame(previous, metro, 0.49)?.data).toBe(country);
	expect(transitionWaterFrame(previous, metro, 0.49)?.opacity).toBeLessThan(0.002);
	expect(transitionWaterFrame(previous, metro, 0.5)?.opacity).toBe(0);
	expect(transitionWaterFrame(previous, metro, 0.51)?.data).toBe(metro);
	expect(transitionWaterFrame(previous, metro, 0.51)?.opacity).toBeLessThan(0.002);
	expect(transitionWaterFrame(previous, metro, 1)).toEqual({ data: metro, opacity: 1 });
	expect(transitionWaterFrame(previous, country, 0.5)?.opacity).toBeCloseTo(0.9, 8);
	expect(transitionWaterFrame(previous, undefined, 0.5)?.opacity).toBeCloseTo(0.4, 8);
	expect(transitionWaterFrame(undefined, metro, 0.5)).toEqual({ data: metro, opacity: 0.5 });
});

test("ramps regional camera speed with symmetric logarithmic easing", () => {
	const duration = 1200;
	const speedAt = (elapsed: number) =>
		((zoomProgress(elapsed + 1, duration) - zoomProgress(elapsed - 1, duration)) * duration) / 2;

	expect(zoomProgress(-1, duration)).toBe(0);
	expect(zoomProgress(0, duration)).toBe(0);
	expect(zoomProgress(120, duration)).toBeCloseTo(0.00496227, 8);
	expect(zoomProgress(240, duration)).toBeCloseTo(0.06494782, 8);
	expect(zoomProgress(480, duration)).toBeCloseTo(0.35, 8);
	expect(zoomProgress(600, duration)).toBeCloseTo(0.5, 8);
	expect(zoomProgress(720, duration)).toBeCloseTo(0.65, 8);
	expect(zoomProgress(duration, duration)).toBe(1);
	expect(zoomProgress(duration + 1, duration)).toBe(1);

	let previousSpeed = 0;
	for (const elapsed of [60, 120, 240, 360, 480]) {
		const speed = speedAt(elapsed);
		expect(speed).toBeGreaterThan(previousSpeed);
		expect(speedAt(duration - elapsed)).toBeCloseTo(speed, 8);
		expect(zoomProgress(elapsed, duration) + zoomProgress(duration - elapsed, duration)).toBeCloseTo(1, 8);
		previousSpeed = speed;
	}
	expect(speedAt(0)).toBeCloseTo(0, 6);
	expect(speedAt(duration)).toBeCloseTo(0, 6);
	expect(speedAt(371)).toBeCloseTo(speedAt(373), 4);
	expect(speedAt(480)).toBeCloseTo(1.5, 8);
	expect(speedAt(600)).toBeCloseTo(1.5, 8);
});

test("fills the transcript width and uses the available height in measured terminal cells", async () => {
	await initTheme(false, "unicode");
	const previous = getCellDimensions();
	const sites = [{ name: "inland", longitude: -100, latitude: 43 }];
	try {
		for (const [widthPx, heightPx] of [
			[9, 18],
			[8, 17],
		] as const) {
			setCellDimensions({ widthPx, heightPx });
			for (const maxRows of [undefined, 12]) {
				const [, ...map] = renderRegionalEdgeMap(sites, 164, "braille", undefined, { maxRows });
				const columns = visibleWidth(map[0]!);
				expect(columns).toBe(164);
				expect(map.length).toBe(
					Math.min(maxRows ?? Infinity, Math.round((columns * widthPx * 9) / (16 * heightPx))),
				);
			}
		}
	} finally {
		setCellDimensions(previous);
	}
});

test("rasterizes fractional map dots and applies each border fade once", async () => {
	const raster = new RegionalEdgeMapRaster(6, 5, [4, 13, 32]);
	raster.dot(0.25, 0.25, 1, [164, 173, 192]);
	raster.stroke(
		{
			id: "overlapping boundaries",
			kind: "countries",
			color: [160, 180, 200],
			opacity: 0.5,
			strokeWidth: 1,
			segments: [
				[1.5, 3.5, 4.5, 3.5],
				[1.5, 3.5, 4.5, 3.5],
			],
		},
		1,
		1,
	);
	const png = await raster.png();
	const idat = png.indexOf("IDAT");
	const pixels = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
	const colorAt = (x: number, y: number) => {
		const index = y * (6 * 3 + 1) + 1 + x * 3;
		return [...pixels.subarray(index, index + 3)];
	};
	expect(colorAt(0, 0)).toEqual([94, 103, 122]);
	expect(colorAt(1, 0)).toEqual([34, 43, 62]);
	expect(colorAt(0, 1)).toEqual([34, 43, 62]);
	expect(colorAt(3, 3)).toEqual([82, 97, 116]);
	expect(colorAt(5, 4)).toEqual([4, 13, 32]);
});

test("rounds the marker fade even when the map dots are not square", async () => {
	const width = 32;
	const ocean: [number, number, number] = [4, 13, 32];
	const green: [number, number, number] = [150, 255, 108];
	const raster = new RegionalEdgeMapRaster(width, width, ocean);
	raster.markers([[16.5, 16.5]], 8, 12, green);
	const png = await raster.png();
	const idat = png.indexOf("IDAT");
	const pixels = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
	const colorAt = (dx: number, dy: number) => {
		const start = (16 + dy) * (width * 3 + 1) + 1 + (16 + dx) * 3;
		return [...pixels.subarray(start, start + 3)];
	};
	expect(colorAt(4, 4)).toEqual(green);
	expect(colorAt(9, 0)).toEqual(colorAt(0, 9));
	expect(colorAt(9, 0)[1]).toBeGreaterThan(ocean[1]);
	expect(colorAt(9, 0)[1]).toBeLessThan(green[1]);
	expect(colorAt(9, 9)).toEqual(ocean);
});

test("renders a continuous 3×3 PoP gradient at measured resolution with evenly spaced map dots", async () => {
	await initTheme(false, "unicode");
	const previousCells = getCellDimensions();
	const previousProtocol = TERMINAL.imageProtocol;
	const sites = [{ name: "test site", latitude: 23, longitude: 24 }];
	const viewport = {
		bounds: [22, 22.5, 26, 23.5] as const,
		land: {
			bounds: [20, 20, 28, 26] as const,
			width: 32,
			spans: Array.from({ length: 24 }, () => [0, 32]),
		},
	};
	let showImages = true;
	const image = new RegionalEdgeMapImage(
		() => {},
		() => showImages,
	);
	const render = (style: "auto" | "braille" | "quadrants" = "auto") =>
		renderRegionalEdgeMap(sites, 40, style, image, viewport);
	const braille = /[\u2801-\u28ff]/u;
	try {
		setCellDimensions({ widthPx: 16, heightPx: 33 });
		setTerminalImageProtocol(null);
		expect(Bun.stripANSI(render().join("\n"))).not.toMatch(braille);
		expect(Bun.stripANSI(render("braille").join("\n"))).toMatch(braille);
		setTerminalImageProtocol(ImageProtocol.Kitty);
		showImages = false;
		expect(Bun.stripANSI(render().join("\n"))).not.toMatch(braille);
		showImages = true;
		expect(Bun.stripANSI(render("quadrants").join("\n"))).not.toMatch(braille);
		render();
		const deadline = performance.now() + 2000;
		let source: ReturnType<typeof inspectionImages>[number] | undefined;
		do {
			const lines = render();
			const id = lines.at(-1)?.match(/\x1b\]777;xcsh-image-frame;(\d+);/u)?.[1];
			if (id) source = inspectionImages().find(entry => entry.id === Number(id));
			if (!source) await Bun.sleep(10);
		} while (!source && performance.now() < deadline);
		expect(source).toBeDefined();

		const widthPx = 640;
		const heightPx = 363;
		expect(getImageDimensions(source!.data, source!.mimeType)).toEqual({ widthPx, heightPx });
		const png = Buffer.from(source!.data, "base64");
		const idat = png.indexOf("IDAT");
		const pixels = inflateSync(png.subarray(idat + 4, idat + 4 + png.readUInt32BE(idat - 4)));
		const redAt = (x: number, y: number) => pixels[y * (widthPx * 3 + 1) + x * 3 + 1]!;
		const { columns, rows, aspect } = regionalEdgeMapSize(40);
		const [west, bottom, east, top] = fitMercatorFrame(viewport.bounds, aspect, false);
		const { longitude, latitude } = sites[0]!;
		const dotX = Math.floor(((longitude - west) / (east - west)) * columns * 2);
		const dotY = Math.floor(
			((projectLatitude(top) - projectLatitude(latitude)) / (projectLatitude(top) - projectLatitude(bottom))) *
				rows *
				4,
		);
		const [, ...textMap] = renderRegionalEdgeMap(sites, 40, "braille", undefined, viewport);
		const expectedMasks = new Map<number, number>();
		const dots = [1, 8, 2, 16, 4, 32, 64, 128];
		for (let row = dotY - 1; row <= dotY + 1; row++) {
			for (let col = dotX - 1; col <= dotX + 1; col++) {
				const cell = Math.floor(row / 4) * columns + Math.floor(col / 2);
				const bit = dots[(row % 4) * 2 + (col % 2)]!;
				expectedMasks.set(cell, (expectedMasks.get(cell) ?? 0) | bit);
			}
		}
		for (const [cell, mask] of expectedMasks) {
			const row = Bun.stripANSI(textMap[Math.floor(cell / columns)]!);
			expect(row[cell % columns]).toBe(String.fromCodePoint(0x2800 + mask));
		}

		const colorAtDot = (col: number, row: number) => {
			const x = Math.floor((col + 0.5) * (widthPx / (columns * 2)));
			const y = Math.floor((row + 0.5) * (heightPx / (rows * 4)));
			const start = y * (widthPx * 3 + 1) + x * 3 + 1;
			return [...pixels.subarray(start, start + 3)];
		};
		for (const dy of [-0.5, 0, 0.5]) {
			for (const dx of [-0.5, 0, 0.5]) {
				expect(colorAtDot(dotX + dx, dotY + dy)).toEqual([150, 255, 108]);
			}
		}
		const greenAtDot = (col: number, row: number) => colorAtDot(col, row)[1]!;
		for (const dy of [-1, 1]) {
			for (const dx of [-1, 1]) {
				const corner = greenAtDot(dotX + dx, dotY + dy);
				expect(corner).toBeGreaterThan(greenAtDot(dotX + dx * 2, dotY + dy * 2));
				for (const side of [greenAtDot(dotX + dx, dotY), greenAtDot(dotX, dotY + dy)]) {
					expect(side).toBeGreaterThan(corner);
					expect(side).toBeLessThan(255);
				}
			}
		}

		const gap = redAt(0, 0);
		// Sample multiple adjacent columns and rows, including across the 2×4 cell boundaries.
		for (let col = 0; col < 8; col++) {
			expect(redAt(col * 8 + 4, 4)).toBeGreaterThan(gap + 20);
			expect(redAt(col * 8, 4)).toBe(gap);
		}
		for (let row = 0; row < 12; row++) {
			expect(redAt(4, Math.floor((row + 0.5) * 8.25))).toBeGreaterThan(gap + 20);
			expect(redAt(4, Math.floor(row * 8.25))).toBe(gap);
		}
	} finally {
		image.dispose();
		setCellDimensions(previousCells);
		setTerminalImageProtocol(previousProtocol);
	}
});

test("keeps country outlines during the Asia to India zoom and adds India's subdivisions", async () => {
	const previous = Bun.env.COLORTERM;
	const view: CloudstatusReport = {
		...report,
		briefing: {
			...report.briefing!,
			groups: [
				{
					...groups[2]!,
					members: [{ id: "mumbai", name: "Mumbai, India", status: "operational", description: "" }],
				},
			],
		},
		enrichment: {
			matched: { mumbai: { name: "mb2-mum", latitude: 19.08, longitude: 72.88 } },
			unmatched: [],
		},
	};
	let reducedMotion = true;
	const data = { groups: view.briefing!.groups.filter(group => group.regional), matched: view.enrichment?.matched };
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => reducedMotion,
		requestRender() {},
	});
	const selectNext = () => {
		explorer.openDropdown(20);
		explorer.handleInput("\x1b[B");
		explorer.handleInput("\r");
	};
	const continentColor = [111, 140, 163] as const;
	const countryColor = [227, 187, 121] as const;
	const ink = (rgb: readonly number[]) => `\x1b[38;2;${rgb.join(";")}m`;
	const continentInk = ink(continentColor);
	const countryInk = ink(countryColor);
	const subdivisionInk = ink([145, 191, 229]);
	const containsTransitionInk = (lines: string[]) =>
		[...lines.join("\n").matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)].some(match => {
			const progress = (Number(match[1]) - continentColor[0]) / (countryColor[0] - continentColor[0]);
			const between = (channel: 1 | 2) =>
				continentColor[channel] + (countryColor[channel] - continentColor[channel]) * progress;
			return (
				progress > 0 &&
				progress < 1 &&
				Math.abs(Number(match[2]) - between(1)) <= 1 &&
				Math.abs(Number(match[3]) - between(2)) <= 1
			);
		});
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const world = explorer.render(76).slice(1, -1);
		expect(world.join("\n")).not.toContain(continentInk);

		selectNext();
		const asia = explorer.render(76).slice(1, -1);
		expect(Bun.stripANSI(asia[0]!)).toContain("Asia ·");
		expect(asia.join("\n")).toContain(continentInk);
		expect(asia.join("\n")).not.toContain(subdivisionInk);

		reducedMotion = false;
		selectNext();
		const transitionDeadline = Date.now() + 1600;
		let inFlight = explorer.render(76).slice(1, -1);
		while (!containsTransitionInk(inFlight) && Date.now() < transitionDeadline) {
			await Bun.sleep(20);
			inFlight = explorer.render(76).slice(1, -1);
		}
		expect(containsTransitionInk(inFlight)).toBe(true);
		expect(inFlight).toHaveLength(asia.length);

		const deadline = Date.now() + 1600;
		let india = explorer.render(76).slice(1, -1);
		while (!india.some(line => line.includes(subdivisionInk)) && Date.now() < deadline) {
			await Bun.sleep(20);
			india = explorer.render(76).slice(1, -1);
		}
		expect(Bun.stripANSI(india[0]!)).toContain("India ·");
		expect(india.join("\n")).toContain(countryInk);
		expect(india.join("\n")).toContain(subdivisionInk);
		expect(india).toHaveLength(asia.length);
	} finally {
		explorer.unmount();
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test.each([
	{ columns: 64, cell: { widthPx: 9, heightPx: 18 }, rows: 18 },
	{ columns: 128, cell: { widthPx: 32, heightPx: 32 }, rows: 72 },
])(
	"renders the measured Kitty canvas at $columns columns from World through a metro and back",
	async ({ columns, cell, rows: height }) => {
		await initTheme(false, "unicode");
		const previousCells = getCellDimensions();
		const previousProtocol = TERMINAL.imageProtocol;
		const view: CloudstatusReport = {
			...report,
			briefing: {
				...report.briefing!,
				groups: [
					{
						...groups[2]!,
						members: [{ id: "osaka", name: "Osaka, Japan", status: "operational", description: "" }],
					},
				],
			},
			enrichment: {
				matched: { osaka: { name: "os1-osa", latitude: 34.69, longitude: 135.5 } },
				unmatched: [],
			},
		};
		const data = { groups: view.briefing!.groups.filter(group => group.regional), matched: view.enrichment?.matched };
		const explorer = new RegionalEdgeExplorer({
			data: () => data,
			mapStyle: () => "braille",
			reducedMotion: () => true,
			showImages: () => true,
			requestRender() {},
		});
		setCellDimensions(cell);
		setTerminalImageProtocol(ImageProtocol.Kitty);
		const dimensions = { widthPx: columns * cell.widthPx, heightPx: height * cell.heightPx };
		let lastImage = 0;

		const expectCanvas = async (title: string) => {
			const deadline = performance.now() + 2000;
			do {
				const [label, ...rows] = explorer.render(columns).slice(1, -1);
				expect(Bun.stripANSI(label!)).toContain(title);
				const marker = rows.at(-1)?.match(/\x1b\]777;xcsh-image-frame;(\d+);\d+;(\d+);(\d+);(\d+)\x07/u);
				const id = Number(marker?.[1]);
				if (marker && id !== lastImage) {
					expect(marker.slice(2).map(Number)).toEqual([height, dimensions.widthPx, dimensions.heightPx]);
					expect(rows).toHaveLength(height);
					const source = inspectionImages().find(image => image.id === id);
					expect(source).toBeDefined();
					expect(getImageDimensions(source!.data, source!.mimeType)).toEqual(dimensions);
					lastImage = id;
					return;
				}
				await Bun.sleep(10);
			} while (performance.now() < deadline);
			throw new Error(`No fresh Kitty image for ${title}`);
		};

		try {
			await expectCanvas("World ·");
			for (const title of ["Asia ·", "Japan · ●", "Japan · Osaka"]) {
				explorer.openDropdown(20);
				explorer.handleInput("\x1b[B");
				explorer.handleInput("\r");
				await expectCanvas(title);
			}
			explorer.openDropdown(20);
			for (let i = 0; i < 3; i++) explorer.handleInput("\x1b[A");
			explorer.handleInput("\r");
			await expectCanvas("World ·");
		} finally {
			explorer.unmount();
			setTerminalImageProtocol(previousProtocol);
			setCellDimensions(previousCells);
		}
	},
);

test("keeps a zoomed map stage the same height and only plots sites in the camera", async () => {
	await initTheme(false, "unicode");
	const sites = [
		{ name: "Phoenix", latitude: 33.45, longitude: -112.07 },
		{ name: "Tokyo", latitude: 35.67, longitude: 139.65 },
	];
	const world = renderRegionalEdgeMap(sites, 60, "braille", undefined, { maxRows: 8 });
	const japan = renderRegionalEdgeMap(sites, 60, "braille", undefined, {
		bounds: [125, 28, 150, 47],
		maxRows: 8,
	});
	expect(world).toHaveLength(9);
	expect(japan).toHaveLength(9);
	expect(Bun.stripANSI(world[0]!)).toContain("2 API sites");
	expect(Bun.stripANSI(japan[0]!)).toContain("1 API site");
	expect(japan.slice(1)).not.toEqual(world.slice(1));
});

test("zooms in on Asia and North America on the 16:9 canvas while retaining their sites", () => {
	const [worldWest, , worldEast] = fitNorthAnchoredFrame(worldBounds(), mapAspect);
	const cases = {
		Asia: [
			{ name: "Mumbai", latitude: 19.08, longitude: 72.88 },
			{ name: "Jakarta", latitude: -6.2, longitude: 106.85 },
			{ name: "Tokyo", latitude: 35.67, longitude: 139.65 },
		],
		"North America": [
			{ name: "Anchorage fixture", latitude: 61.22, longitude: -149.9 },
			{ name: "Montréal", latitude: 45.5, longitude: -73.57 },
			{ name: "Querétaro", latitude: 20.59, longitude: -100.39 },
		],
	};
	for (const [region, sites] of Object.entries(cases)) {
		const [west, south, east, north] = fitNorthAnchoredFrame(regionCamera(region, sites)!, mapAspect);
		expect(east - west).toBeLessThan((worldEast - worldWest) * 0.8);
		expect(north).toBeCloseTo(region === "Asia" ? 46 : 62.22, 8);
		for (const { latitude, longitude } of sites) {
			expect(latitude).toBeGreaterThan(south);
			expect(latitude).toBeLessThan(north);
			expect(longitude).toBeGreaterThan(west);
			expect(longitude).toBeLessThan(east);
		}
	}
});

test("renders the Great Lakes and their outlet rivers in country and world maps", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const sites = [
			{ name: "Toronto", latitude: 43.65, longitude: -79.38 },
			{ name: "Montréal", latitude: 45.5, longitude: -73.57 },
		];
		const bounds = countryCamera("Canada", sites)!;
		const [label, ...canada] = renderRegionalEdgeMap(sites, 108, "braille", undefined, { bounds });
		const cells = getCellDimensions();
		const aspect = (108 * cells.widthPx) / (canada.length * cells.heightPx);
		const [west, south, east, north] = fitMercatorFrame(bounds, aspect, false);
		const x = Math.floor(((-77.66 - west) / (east - west)) * 108);
		const y = Math.floor(
			((projectLatitude(north) - projectLatitude(43.67)) / (projectLatitude(north) - projectLatitude(south))) *
				canada.length,
		);
		expect(Bun.stripANSI(label!)).toContain("2 API sites");
		expect(truecolorCell(canada[y]!, x)).toMatchObject({ glyph: " ", paper: [4, 13, 32] });
		expect(hasDarkWater(canada)).toBe(true);

		const [, ...world] = renderRegionalEdgeMap(sites, 108, "braille");
		expect(hasDarkWater(world)).toBe(true);
		const [dotX, dotY] = worldMapDot(-87.9, 47.55, 108, world.length);
		const { glyph } = truecolorCell(world[Math.floor(dotY / 4)]!, Math.floor(dotX / 2));
		const mask = glyph === " " ? 0 : glyph!.charCodeAt(0) - 0x2800;
		const bit = [1, 8, 2, 16, 4, 32, 64, 128][(dotY % 4) * 2 + (dotX % 2)]!;
		expect(mask & bit).toBe(0);
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("shows Lake Simcoe and distinguishes national and provincial borders in Canada", async () => {
	const previous = Bun.env.COLORTERM;
	const matched = {
		toronto: { name: "tr2-tor", latitude: 43.65, longitude: -79.38 },
		montreal: { name: "mtl7-mon", latitude: 45.5, longitude: -73.57 },
	};
	const view: CloudstatusReport = {
		...report,
		briefing: {
			...report.briefing!,
			groups: [
				{
					id: "na",
					name: "North America PoPs",
					description: "",
					status: "operational",
					regional: true,
					members: [
						{ id: "toronto", name: "Toronto, Canada", status: "operational", description: "" },
						{ id: "montreal", name: "Montreal, Canada", status: "operational", description: "" },
					],
				},
			],
		},
		enrichment: { matched, unmatched: [] },
	};
	const data = { groups: view.briefing!.groups.filter(group => group.regional), matched: view.enrichment?.matched };
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => true,
		requestRender() {},
	});
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		explorer.render(108).slice(1, -1);
		explorer.openDropdown(20);
		explorer.handleInput("\x1b[B");
		explorer.handleInput("\x1b[B");
		explorer.handleInput("\r");
		const [label, ...map] = explorer.render(108).slice(1, -1);
		expect(Bun.stripANSI(label!)).toContain("Canada · ● 2 API sites");
		const { widthPx, heightPx } = getCellDimensions();
		const aspect = (106 * widthPx) / (map.length * heightPx);
		const [west, south, east, north] = fitMercatorFrame(
			countryCamera("Canada", Object.values(matched))!,
			aspect,
			false,
		);
		const column = 1 + Math.floor(((-79.33 - west) / (east - west)) * 106);
		const row = Math.floor(
			((projectLatitude(north) - projectLatitude(44.43)) / (projectLatitude(north) - projectLatitude(south))) *
				map.length,
		);
		expect(truecolorCell(map[row]!, column).ink).toEqual([4, 13, 32]);
		expect(map.some(line => line.includes("\x1b[38;2;227;187;121m"))).toBe(true);
		expect(map.some(line => line.includes("\x1b[38;2;145;191;229m"))).toBe(true);
	} finally {
		explorer.unmount();
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("resolves Japanese islands and nearby straits in the country-scale land atlas", async () => {
	const { width, south, north, spans } = regionalEdgeLand;
	const onLand = (longitude: number, latitude: number) => {
		const column = Math.floor(((longitude + 180) * width) / 360);
		const row = Math.floor(((north - latitude) * spans.length) / (north - south));
		return spans[row]!.filter(edge => edge <= column).length % 2 === 1;
	};
	expect(onLand(138.38, 38.02)).toBe(true); // Sado
	expect(onLand(133.29, 36.2)).toBe(true); // Dōgo
	expect(onLand(129.55, 34.32)).toBe(false); // Tsushima Strait
	expect(onLand(139.78, 35.48)).toBe(false); // Tokyo Bay

	await initTheme(false, "unicode");
	const sites = [
		{ name: "Tokyo", latitude: 35.66, longitude: 139.72 },
		{ name: "Osaka", latitude: 34.69, longitude: 135.5 },
	];
	const camera = countryCamera("Japan", sites)!;
	const size = regionalEdgeMapSize(163, 49, true);
	const [west, southEdge, east, northEdge] = fitMercatorFrame(camera, size.aspect, false);
	const [label, ...map] = renderRegionalEdgeMap(sites, 163, "braille", undefined, {
		bounds: camera,
		maxRows: 49,
		framed: true,
	});
	expect(Bun.stripANSI(label!)).toContain("2 API sites");
	const x = Math.floor(((138.38 - west) / (east - west)) * size.columns * 2);
	const northY = projectLatitude(northEdge);
	const southY = projectLatitude(southEdge);
	const y = Math.floor(((northY - projectLatitude(38.02)) / (northY - southY)) * size.rows * 4);
	const glyph = Bun.stripANSI(map[Math.floor(y / 4)]!)[Math.floor(x / 2)]!;
	const dots = [1, 8, 2, 16, 4, 32, 64, 128];
	expect((glyph.codePointAt(0)! - 0x2800) & dots[(y % 4) * 2 + (x % 2)]!).toBeGreaterThan(0);
});

test("bundles detailed coastlines for Mumbai and Osaka metro views", () => {
	expect(metroBoundary("IN", "Mumbai")?.land?.width).toBe(1024);
	expect(metroBoundary("JP", "Osaka")?.land?.width).toBe(1024);
});

test("keeps a detailed shoreline when a wider map extends beyond its raster", async () => {
	await initTheme(false, "unicode");
	const site = { name: "fixture", latitude: 0, longitude: 0 };
	const [label, ...map] = renderRegionalEdgeMap([site], 120, "braille", undefined, {
		bounds: [-1, -0.5, 1, 0.5],
		maxRows: 12,
		land: { bounds: [-0.2, -0.2, 0.2, 0.2], width: 64, spans: Array.from({ length: 32 }, () => [0, 64]) },
	});
	expect(Bun.stripANSI(label!)).toContain("● 1 API site");
	const middle = Bun.stripANSI(map[Math.floor(map.length / 2)]!);
	expect(middle.slice(0, 12)).toBe(" ".repeat(12));
	expect(middle.slice(52, 66)).toMatch(/[\u2801-\u28ff]/u);
});

test("uses the detailed shoreline and territory boundary for the Hong Kong country view", async () => {
	await initTheme(false, "unicode");
	const site = { name: "hk2-hkg", latitude: 22.319, longitude: 114.17 };
	const detail = metroBoundary("HK", "Hong Kong")!;
	const land = detail.land!;
	expect(land.width).toBe(1024);
	const isLand = (longitude: number, latitude: number) => {
		const [west, south, east, north] = land.bounds;
		const x = Math.floor((land.width * (longitude - west)) / (east - west));
		const y = Math.floor((land.spans.length * (north - latitude)) / (north - south));
		return land.spans[y]!.filter(edge => edge <= x).length % 2 === 1;
	};
	expect(isLand(114.18, 22.26)).toBe(true);
	expect(isLand(114.16, 22.295)).toBe(false);
	expect(isLand(114.235, 22.17)).toBe(false);

	const region: StatusGroup = {
		...groups[2]!,
		members: [{ id: "hk", name: "Hong Kong, Asia", status: "operational", description: "" }],
	};
	const data = selectRegionalEdges([region], { hk: site }, { query: "Hong Kong" });
	expect(data.focus).toContain(":Hong Kong");
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => true,
		requestRender() {},
	});
	try {
		const width = 72;
		const water = metroWater("HK", "Hong Kong")!;
		const expected = renderRegionalEdgeMap([site], width, "braille", undefined, {
			framed: true,
			bounds: metroCamera(detail.bounds, [site]),
			land,
			boundaries: [{ layer: detail.layer!, opacity: 1 }],
			water: { data: water, opacity: 1 },
		}).slice(1);
		const actual = explorer.render(width).slice(2, -1);
		expect(actual).toHaveLength(expected.length);
		expect(actual.every((row, i) => Bun.stripANSI(row).slice(1, -1) === Bun.stripANSI(expected[i]!))).toBe(true);
	} finally {
		explorer.unmount();
	}
});

test("fits Canada around Toronto and Montréal when their coordinates are available", () => {
	const sites = [
		{ name: "Toronto", latitude: 43.65, longitude: -79.38 },
		{ name: "Montréal", latitude: 45.5, longitude: -73.57 },
	];
	const [west, south, east, north] = fitMercatorFrame(countryCamera("Canada", sites)!, 16 / 9, false);
	expect(east - west).toBeLessThan(10);
	for (const { latitude, longitude } of sites) {
		expect(longitude).toBeGreaterThan(west);
		expect(longitude).toBeLessThan(east);
		expect(latitude).toBeGreaterThan(south);
		expect(latitude).toBeLessThan(north);
	}

	const [fullWest, , fullEast] = countryCamera("CA", [])!;
	expect(fullEast - fullWest).toBeGreaterThan(60);
});

test.each([
	{
		border: "California–Nevada",
		points: [
			[-120, 41.25],
			[-120, 39.5],
			[-117.76, 37.42],
			[-116.18, 36.21],
		] as const,
	},
	{
		border: "Colorado–Kansas",
		points: [
			[-102.04, 37.56],
			[-102.04, 38.12],
			[-102.05, 38.69],
			[-102.05, 39.81],
		] as const,
	},
	{
		border: "Iowa–Illinois",
		points: [
			[-91.41, 40.55],
			[-90.95, 41.03],
			[-90.34, 41.66],
			[-90.17, 42.1],
		] as const,
	},
])("projects the $border state border", ({ points }) => {
	const layer = administrativeLayer("US")!;
	// Sample Natural Earth v5.1.2 along each line, allowing for simplification and rounding.
	const tolerance = 0.07;
	for (const [lon, lat] of points) {
		const bounds = [lon - tolerance, lat - tolerance, lon + tolerance, lat + tolerance] as const;
		const [boundary] = projectBoundaries([{ layer, opacity: 1 }], bounds, 160, 90);
		expect(boundary?.segments.length ?? 0).toBeGreaterThan(0);
	}
});

test("uses continent, country, and metro zoom levels with the corresponding borders", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const sites = [{ name: "Ashburn", longitude: -77.49, latitude: 39.04 }];
		const region = regionCamera("North America", sites)!;
		const country = countryCamera("United States", sites)!;
		const ashburn = metroBoundary("US", "Ashburn")!;
		const city = metroCamera(ashburn.bounds, sites)!;
		expect(region[2] - region[0]).toBeGreaterThan(country[2] - country[0]);
		expect(country[2] - country[0]).toBeGreaterThan((city[2] - city[0]) * 20);
		expect(ashburn.label).toBe("Ashburn CDP");
		const levels = [
			{ bounds: region, layer: administrativeLayer()!, tone: [111, 140, 163] },
			{ bounds: country, layer: administrativeLayer("US")!, tone: [137, 153, 175] },
			{ bounds: city, layer: ashburn.layer!, tone: [178, 198, 217] },
		];
		const world = renderRegionalEdgeMap(sites, 76, "braille");
		for (const { bounds, layer, tone } of levels) {
			const [caption, ...rows] = renderRegionalEdgeMap(sites, 76, "braille", undefined, {
				bounds,
				maxRows: 14,
				boundaries: [{ layer, opacity: 1 }],
			});
			const ink = `\x1b[38;2;${tone.join(";")}m`;
			expect(world.join("\n")).not.toContain(ink);
			expect(rows.join("\n")).toContain(ink);
			expect(Bun.stripANSI(caption!)).toContain("1 API site");
			expect(rows).toHaveLength(14);
		}
		expect(metroBoundary("AE", "Dubai")?.layer).toBeUndefined();
		const dubai = metroCamera(undefined, [{ name: "Dubai", longitude: 55.27, latitude: 25.2 }])!;
		expect(dubai[2] - dubai[0]).toBeLessThan(0.5);
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("centers a selected PoP outside the city and includes its complete city limits", () => {
	const limits = [8.4, 49.98, 8.8, 50.18] as const;
	const sibling = { name: "city-site", longitude: 8.65, latitude: 50.08 };
	const outside = { name: "outside-site", longitude: 7.6, latitude: 50.41 };
	const bounds = metroCamera(limits, [sibling, outside], outside)!;
	const [west, south, east, north] = fitMercatorFrame(bounds, 16 / 9, true);
	expect((west + east) / 2).toBeCloseTo(outside.longitude, 8);
	expect((projectLatitude(south) + projectLatitude(north)) / 2).toBeCloseTo(projectLatitude(outside.latitude), 8);
	expect(west).toBeLessThan(limits[0]);
	expect(south).toBeLessThan(limits[1]);
	expect(east).toBeGreaterThan(limits[2]);
	expect(north).toBeGreaterThan(limits[3]);

	const siblingBounds = metroCamera(limits, [sibling, outside], sibling)!;
	expect((siblingBounds[0] + siblingBounds[2]) / 2).toBeCloseTo(sibling.longitude, 8);
	expect(siblingBounds[2] - siblingBounds[0]).toBeLessThan(east - west);
});

test("selecting either same-metro PoP puts its green marker at the center of the map", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	await initTheme(false, "unicode");
	const view: CloudstatusReport = {
		...report,
		briefing: {
			...report.briefing!,
			groups: [
				{
					id: "europe",
					name: "Europe PoPs",
					description: "",
					status: "operational",
					regional: true,
					members: [
						{ id: "central", name: "Milan (mil1), Italy", status: "operational", description: "" },
						{ id: "outlying", name: "Milan (mil2), Italy", status: "operational", description: "" },
					],
				},
			],
		},
		enrichment: {
			matched: {
				central: { name: "mil1", longitude: 9.19, latitude: 45.465 },
				outlying: { name: "mil2", longitude: 9.274, latitude: 45.583 },
			},
			unmatched: [],
		},
	};
	const data = { groups: view.briefing!.groups.filter(group => group.regional), matched: view.enrichment?.matched };
	const explorer = new RegionalEdgeExplorer({
		data: () => data,
		mapStyle: () => "braille",
		reducedMotion: () => true,
		requestRender() {},
	});
	const select = (code: string) => {
		explorer.render(73).slice(1, -1);
		explorer.openDropdown(20);
		const rows = explorer.renderDropdown(56, 20);
		const row = rows.findIndex(line => Bun.stripANSI(line).includes(code));
		expect(row).toBeGreaterThanOrEqual(0);
		for (const suffix of ["M", "m"]) {
			const event = parseSgrMouse(`\x1b[<0;6;${row + 1}${suffix}`)!;
			explorer.routeMouse(event, event.row);
		}
		const [label, ...map] = explorer.render(73).slice(1, -1);
		expect(Bun.stripANSI(label!)).toContain("Italy · Milan");
		const middle = (map.length - 1) / 2;
		expect(
			map.slice(Math.floor(middle), Math.ceil(middle) + 1).map(line => truecolorCell(line, 36).ink),
		).toContainEqual([150, 255, 108]);
		return map;
	};
	try {
		expect(select("Milan, mil1")).not.toEqual(select("Milan, mil2"));
	} finally {
		explorer.unmount();
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("uses ocean blue for detailed metro lakes", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const toronto = { name: "Toronto", latitude: 43.65, longitude: -79.38 };
		const limits = metroBoundary("CA", "Toronto")!;
		const water = metroWater("CA", "Toronto")!;
		expect(water.raster.spans.some(row => row.length > 0)).toBe(true);
		expect(water.rivers?.paths.length ?? 0).toBeGreaterThan(0);
		const bounds = metroCamera(limits.bounds, [toronto])!;
		const lakes = { ...water, rivers: undefined, wide: water.wide && { ...water.wide, rivers: undefined } };
		const viewport = { bounds, maxRows: 14, boundaries: [{ layer: limits.layer!, opacity: 1 }] };
		const [label, ...map] = renderRegionalEdgeMap([toronto], 73, "braille", undefined, {
			...viewport,
			water: { data: lakes, opacity: 1 },
		});
		expect(Bun.stripANSI(label!)).toContain("1 API site");
		expect(hasDarkWater(map)).toBe(true);
		expect(map.join("\n")).toContain(popMarkerInk());
		const [, ...withoutDetail] = renderRegionalEdgeMap([toronto], 73, "braille", undefined, viewport);
		expect(hasDarkWater(withoutDetail)).toBe(false);
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("fills the wider PoP-centered London canvas with waterways beyond the detailed city snapshot", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const london = metroBoundary("GB", "London")!;
		const water = metroWater("GB", "London")!;
		const limits = london.bounds!;
		expect(waterForViewport(water, limits).id).toBe(water.id);
		const outside = { name: "west-of-london fixture", longitude: -0.63, latitude: 51.51 };
		const bounds = metroCamera(limits, [outside], outside)!;
		const frame = fitMercatorFrame(bounds, 16 / 9, true);
		const expanded = waterForViewport(water, frame);
		expect(expanded.id).toBe("water:gb:london:wide");
		expect(expanded.raster.bounds[0]).toBeLessThanOrEqual(frame[0]);
		expect(expanded.raster.bounds[2]).toBeGreaterThanOrEqual(frame[2]);
		const [, ...map] = renderRegionalEdgeMap([outside], 73, "braille", undefined, {
			bounds,
			keepCenter: true,
			maxRows: 14,
			land: london.land,
			boundaries: [{ layer: london.layer!, opacity: 1 }],
			water: { data: water, opacity: 1 },
		});
		expect(hasDarkWater(map, 16)).toBe(true);
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("does not place PoP dots on mapped inland water", async () => {
	await initTheme(false, "unicode");
	const sites = [{ name: "submerged fixture", latitude: 39.04, longitude: -77.49 }];
	const rows = renderRegionalEdgeMap(sites, 60, "braille", undefined, {
		bounds: [-77.7, 38.9, -77.3, 39.2],
		maxRows: 10,
		water: {
			opacity: 1,
			data: {
				id: "water:test",
				raster: {
					bounds: [-79, 38, -76, 41],
					width: 2,
					spans: [
						[0, 2],
						[0, 2],
					],
				},
			},
		},
	});
	expect(Bun.stripANSI(rows[0]!)).toContain("0/1 API site");
	expect(rows.slice(1).join("\n")).not.toContain(popMarkerInk());
});

test("fills the country zoom canvas with surrounding geography at both sides", async () => {
	await initTheme(false, "unicode");
	const [legend, ...rows] = renderRegionalEdgeMap(
		[{ name: "Milan", latitude: 45.46, longitude: 9.19 }],
		76,
		"braille",
		undefined,
		{ bounds: [5.5, 34.5, 19.5, 48], maxRows: 14 },
	);
	expect(Bun.stripANSI(legend!)).toContain("1 API site");
	expect(rows).toHaveLength(14);
	const northernRows = rows.slice(1, 9).map(line => Bun.stripANSI(line));
	expect(northernRows.some(row => /[\u2801-\u28ff]/u.test(row.slice(0, 6)))).toBe(true);
	expect(northernRows.some(row => /[\u2801-\u28ff]/u.test(row.slice(-6)))).toBe(true);
});

test("keeps both projected land-site centers when Braille markers overlap in a cell", async () => {
	await initTheme(false, "unicode");
	const [legend, ...land] = renderRegionalEdgeMap(
		[
			{ name: "west", latitude: 43, longitude: -103.1 },
			{ name: "east", latitude: 44, longitude: -101.8 },
		],
		108,
		"braille",
	);
	expect(Bun.stripANSI(legend!)).toContain("● 2 API sites");
	const [westDotCol, westDotRow] = worldMapDot(-103.1, 43, 108, land.length);
	const [eastDotCol, eastDotRow] = worldMapDot(-101.8, 44, 108, land.length);
	expect(Math.floor(eastDotCol / 2)).toBe(Math.floor(westDotCol / 2));
	const row = Math.floor(westDotRow / 4);
	expect(Math.floor(eastDotRow / 4)).toBe(row);
	const bits = [1, 8, 2, 16, 4, 32, 64, 128];
	const centerBits = bits[(westDotRow % 4) * 2 + (westDotCol % 2)]! | bits[(eastDotRow % 4) * 2 + (eastDotCol % 2)]!;
	const glyph = Bun.stripANSI(land[row]!)[Math.floor(westDotCol / 2)]!;
	expect((glyph.charCodeAt(0) - 0x2800) & centerBits).toBe(centerBits);
	expect(land[row]).toContain(popMarkerInk() + glyph);
	expect(land.join("\n")).toMatch(/[⠁-⣿]/u);
	expect(land.every(line => visibleWidth(line) <= 108)).toBe(true);
});

test("keeps inland metro PoPs on the Braille dots projected from their coordinates", async () => {
	await initTheme(false, "unicode");
	const sites = [
		{ name: "Phoenix", latitude: 33.4484, longitude: -112.074 },
		{ name: "Madrid", latitude: 40.4168, longitude: -3.7038 },
		{ name: "Frankfurt", latitude: 50.1109, longitude: 8.6821 },
	];
	const [label, ...map] = renderRegionalEdgeMap(sites, 108, "braille");
	expect(Bun.stripANSI(label!)).toContain("3 API sites");
	const dots = [1, 8, 2, 16, 4, 32, 64, 128];
	for (const site of sites) {
		const [x, y] = worldMapDot(site.longitude, site.latitude, 108, map.length);
		const row = map[Math.floor(y / 4)]!;
		const glyph = Bun.stripANSI(row)[Math.floor(x / 2)]!;
		const centerBit = dots[(y % 4) * 2 + (x % 2)]!;
		expect((glyph.charCodeAt(0) - 0x2800) & centerBit).toBe(centerBit);
		expect(row).toContain(popMarkerInk() + glyph);
	}
});

function truecolorCell(line: string, column: number) {
	let ink: number[] = [];
	let paper: number[] = [];
	let x = 0;
	for (const token of line.matchAll(/\x1b\[(\d+);2;(\d+;\d+;\d+)m|\x1b\[[\d;]+m|([^\x1b])/gu)) {
		if (token[1] === "38") ink = token[2]!.split(";").map(Number);
		else if (token[1] === "48") paper = token[2]!.split(";").map(Number);
		else if (token[3] && x++ === column) return { ink, paper, glyph: token[3] };
	}
	throw new Error("Missing map cell");
}

function hasDarkWater(lines: readonly string[], maxColumns = Infinity): boolean {
	return lines.some(line => {
		const columns = Math.min(maxColumns, visibleWidth(line));
		for (let column = 0; column < columns; column++) {
			const { glyph, ink } = truecolorCell(line, column);
			if (glyph !== " " && ink.join(";") === "4;13;32") return true;
		}
		return false;
	});
}

test("blends muted terrain across map cells and keeps the named geographic colors", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode", undefined, undefined, undefined, "dark");
		for (const style of ["braille", "quadrants"] as const) {
			const [, ...rows] = renderRegionalEdgeMap([{ name: "inland", latitude: 43, longitude: -100 }], 108, style);
			const colorAt = (lat: number, lon: number) => {
				const { glyph, ink, paper } = worldMapCell(rows, lat, lon);
				return glyph === " " ? paper : ink;
			};
			expect(colorAt(0, -130)).toEqual([4, 13, 32]);
			const [greenRed, green] = colorAt(-5, -62);
			const [desertRed, , desertBlue] = colorAt(26, 14);
			const [rockRed, , rockBlue] = colorAt(32, 89);
			expect(green! - greenRed!).toBeGreaterThan(3);
			expect(green! - greenRed!).toBeLessThan(20);
			expect(green!).toBeLessThanOrEqual(103);
			expect(desertRed! - desertBlue!).toBeGreaterThan(8);
			expect(desertRed! - desertBlue!).toBeLessThan(32);
			expect(desertRed!).toBeLessThanOrEqual(114);
			expect(Math.abs(rockRed! - rockBlue!)).toBeLessThan(20);
			const [, ...greenland] = renderRegionalEdgeMap([], 108, style, undefined, {
				bounds: [-55, 67, -30, 75],
			});
			const ice = truecolorCell(greenland[Math.floor(greenland.length / 2)]!, 54);
			expect(Math.min(...(ice.glyph === " " ? ice.paper : ice.ink))).toBeGreaterThan(190);
			const africa = [5, 8, 15, 22, 27].map(lat => colorAt(lat, 20));
			expect(
				Math.max(
					...africa.slice(1).flatMap((rgb, i) => rgb.map((channel, c) => Math.abs(channel - africa[i]![c]!))),
				),
			).toBeLessThan(24);
		}
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("uses the same Braille backing with and without markers and leaves offshore water dark blue", async () => {
	const previous = Bun.env.COLORTERM;
	Bun.env.COLORTERM = "truecolor";
	try {
		await initTheme(false, "unicode");
		const inland = { name: "inland", latitude: 43, longitude: -100 };
		const reference = { name: "reference", latitude: 33.4484, longitude: -112.074 };
		const [legend, ...map] = renderRegionalEdgeMap(
			[inland, reference, { name: "offshore", latitude: 0, longitude: -130 }],
			108,
			"braille",
		);
		const [, ...withoutMarker] = renderRegionalEdgeMap([reference], 108, "braille");
		const marker = worldMapCell(map, inland.latitude, inland.longitude);
		const land = worldMapCell(withoutMarker, inland.latitude, inland.longitude);
		expect(Bun.stripANSI(legend!)).toContain("2/3 API sites");
		expect(marker.glyph).not.toBe(land.glyph);
		expect(marker.paper).toEqual(land.paper);
		expect(marker.paper).not.toEqual([4, 13, 32]);
		expect(worldMapCell(map, 0, -130)).toMatchObject({
			glyph: " ",
			paper: [4, 13, 32],
		});
	} finally {
		if (previous === undefined) delete Bun.env.COLORTERM;
		else Bun.env.COLORTERM = previous;
	}
});

test("shows simple notice timing without a second disclosure and keeps unique evidence expandable", async () => {
	await initTheme(false, "unicode");
	const simple: StatusNotice = {
		id: "simple",
		kind: "maintenance",
		name: "Maintenance pause",
		status: "scheduled",
		impact: "maintenance",
		publishedAt: "2026-12-10T12:00:00Z",
		start: "2026-12-22T08:00:00Z",
		end: "2026-12-27T03:00:00Z",
		link: `${F5_STATUSPAGE}/incidents/simple`,
		affected: [],
		updates: [{ at: "2026-12-10T12:00:00Z", status: "scheduled", body: "Maintenance pause", affected: [] }],
	};
	const detailed: StatusNotice = {
		...simple,
		id: "detailed",
		name: "Planned Maintenance Notification for F5 Distributed Cloud DNS service maintenance",
		impact: "major",
		affected: ["DNS"],
		updates: [
			{
				at: simple.publishedAt,
				status: "scheduled",
				body: "DNS configuration propagation may slow.",
				affected: ["DNS"],
			},
		],
	};
	const card = new CloudstatusCardComponent(
		"cloud",
		{
			...report,
			operation: "maintenance",
			briefing: { ...report.briefing!, maintenance: [simple, detailed] },
		},
		() => {},
	);
	const expanded = new Set<string>();
	card.setExpandedRows(expanded);
	const rendered = () => card.render(112).join("\n");
	const collapsed = rendered();
	expect(Bun.stripANSI(collapsed)).toContain(
		"Maintenance pause · In window · 2026-12-22 08:00 → 2026-12-27 03:00 UTC",
	);
	expect(collapsed).toContain(simple.link);
	expect(card.rowDisclosures.map(control => control.id)).toEqual(["cloud:notice:maintenance:detailed"]);
	expanded.add("cloud:notice:maintenance:detailed");
	const detail = Bun.stripANSI(rendered());
	expect(detail.match(/DNS service maintenance/g)).toHaveLength(1);
	expect(detail).not.toContain("Planned Maintenance Notification");
	expect(detail.match(/Affected · DNS/g)).toHaveLength(1);
	expect(detail).toContain("DNS configuration propagation may slow.");
	card.report = {
		...card.report,
		briefing: { ...card.report.briefing!, maintenance: [detailed] },
	};
	card.setExpandedRows(new Set(["cloud:maintenance"]));
	expect(Bun.stripANSI(rendered())).toContain("DNS configuration propagation may slow.");
	expect(card.rowDisclosures.map(control => control.id)).toEqual(["cloud:maintenance"]);
	card.report = {
		...card.report,
		briefing: {
			...card.report.briefing!,
			maintenance: [
				{
					...detailed,
					start: "2026-12-27T08:00:00Z",
					end: "2026-12-27T10:00:00Z",
				},
				simple,
			],
		},
	};
	const narrow = card.render(46).map(line => Bun.stripANSI(line));
	expect(narrow.some(line => line.includes("2026-12-27 08:00 → 10:00 UTC · 1 affected"))).toBe(true);
});

test("keeps current incidents and scheduled maintenance above the open uptime calendar", async () => {
	await initTheme(false, "unicode");
	const incident: StatusNotice = {
		id: "activeincident",
		kind: "incident",
		name: "Investigating DNS propagation",
		status: "monitoring",
		impact: "none",
		publishedAt: "2026-12-25T11:00:00Z",
		start: "",
		end: "",
		link: "",
		affected: [],
		updates: [],
	};
	const maintenance: StatusNotice = {
		...incident,
		id: "scheduledwindow",
		kind: "maintenance",
		name: "Regional Edge capacity maintenance",
		status: "scheduled",
		start: "2026-12-27T08:00:00Z",
		end: "2026-12-27T10:00:00Z",
	};
	const uptimeReport: CloudstatusReport = {
		...report,
		operation: "uptime",
		briefing: { ...report.briefing!, incidents: [incident], maintenance: [maintenance] },
	};
	const client = new StatuspageClient(undefined, {
		fetch: async () => Response.json(calendarResponse("servicegroup", 1)),
	});
	const refreshed = Promise.withResolvers<void>();
	const card = new CloudstatusCardComponent(
		"cloud",
		uptimeReport,
		refreshed.resolve,
		async () => ({}),
		(id, page, signal) => client.uptimeCalendar(id, page, signal),
	);
	const render = () => card.render(120).map(line => Bun.stripANSI(line));
	try {
		render();
		await refreshed.promise;
		const lines = render();
		const incidentRow = lines.findIndex(line => line.includes("Current Incidents · 1"));
		const maintenanceRow = lines.findIndex(line => line.includes("Scheduled Maintenance · 1"));
		const calendarRow = lines.findIndex(line => line.includes("October 2026"));
		expect(incidentRow).toBeGreaterThanOrEqual(0);
		expect(maintenanceRow).toBeGreaterThan(incidentRow);
		expect(calendarRow).toBeGreaterThan(maintenanceRow);
		expect(lines.join("\n")).toContain(incident.name);
		expect(lines.join("\n")).toContain(maintenance.name);
		expect(lines.join("\n")).toContain("2026-12-27 08:00 → 10:00 UTC");
		const summary = cloudstatusSummary(uptimeReport);
		expect(summary).toContain(incident.name);
		expect(summary).toContain(maintenance.name);
	} finally {
		card.unmount();
	}
});

test("uptime day inspection supports keyboard browsing and opens related notices in the sidebar", async () => {
	await initTheme(false, "unicode");
	const terminal = new VirtualTerminal(118, 32);
	const ui = new TUI(terminal);
	const opened: string[] = [];
	const related: string[] = [];
	const viewport = new TranscriptViewport(
		() => "days",
		() => "Ctrl+O",
		{
			copyOnRelease: true,
			copy: async () => ({ ok: true, delivery: "copied" }),
			requestRender: () => ui.requestRender(),
			openLink: href => opened.push(href),
			openStatusNotice: notice => related.push(notice.id),
		},
	);
	const client = new StatuspageClient(undefined, { fetch: async () => Response.json(response) });
	const loaded = Promise.withResolvers<void>();
	const card = new CloudstatusCardComponent(
		"cloud",
		{
			...report,
			history: [],
			historySources: [`${F5_STATUSPAGE}/api/v2/incidents.json`],
			briefing: {
				...report.briefing!,
				groups: [
					...groups,
					...["West", "North", "East"].map(id => ({
						id,
						name: id,
						description: "",
						status: "operational",
						members: [],
						regional: true,
					})),
				],
			},
		},
		() => {
			ui.requestRender();
			loaded.resolve();
		},
		(groups, signal) => client.uptime(groups, signal),
	);
	ui.addChild(viewport);
	ui.setInlineViewport(viewport, () => true);
	ui.addInputListener(data => {
		if (!viewport.navigate(data, true)) return;
		ui.requestRender();
		return { consume: true };
	});
	viewport.addChild(card);
	const snapshot = async () => {
		await new Promise(resolve => setImmediate(resolve));
		return terminal.flushAndGetViewport();
	};
	ui.start();
	try {
		await loaded.promise;
		const before = await snapshot();
		const chart = before.findIndex(line => line.includes("▮"));
		const day = card.rowDisclosures.find(row => row.id === "cloud:uptime:servicegroup:2026-10-01");
		const caption = before.findIndex(line => line.includes("90 days ago"));
		expect(day).toBeDefined();
		expect(chart).toBeGreaterThanOrEqual(0);
		expect(caption).toBeGreaterThanOrEqual(0);
		expect(card.rowDisclosures.find(row => row.id === "cloud:uptime:servicegroup")?.keyboardOnly).toBe(true);
		terminal.sendInput(`\x1b[<35;6;${caption + 1}M`);
		expect(await snapshot()).toEqual(before);
		terminal.sendInput(`\x1b[<35;${day!.start + 1};${chart + 1}M`);
		const hovered = await snapshot();
		expect(hovered.join("\n")).toContain("Partial outage · 6 min");
		expect(hovered.join("\n")).toContain("A related incident");
		expect(hovered[chart]).toBe(before[chart]);
		const healthy = card.rowDisclosures.find(row => row.id === "cloud:uptime:servicegroup:2026-10-02");
		expect(healthy).toBeDefined();
		terminal.sendInput(`\x1b[<35;${healthy!.start + 1};${chart + 1}M`);
		expect(await snapshot()).toEqual(before);
		terminal.sendInput(`\x1b[<35;${day!.start + 1};${chart + 1}M`);
		expect((await snapshot()).join("\n")).toContain("A related incident");
		const linkRow = hovered.findIndex(line => line.includes("A related incident"));
		const linkCol = hovered[linkRow]!.indexOf("A related incident");
		terminal.sendInput(`\x1b[<35;${linkCol + 1};${linkRow + 1}M`);
		expect((await snapshot()).join("\n")).toContain("A related incident");
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;${linkCol + 1};${linkRow + 1}${suffix}`);
		await snapshot();
		expect(opened).toEqual([]);
		expect(related).toEqual(["incident123"]);
		terminal.sendInput(`\x1b[<35;1;${chart + 1}M`);
		expect((await snapshot()).join("\n")).not.toContain("Partial outage");
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;${day!.start + 1};${chart + 1}${suffix}`);
		const selected = (await snapshot()).join("\n");
		expect(selected).toContain("1 Oct 2026");
		expect(selected).toContain("Partial outage · 6 min");
		terminal.sendInput("\x1b[C");
		const next = (await snapshot()).join("\n");
		expect(next).toContain("2 Oct 2026");
		expect(next).toContain("No downtime recorded on this day.");
		expect(next).not.toContain("Partial outage");
		terminal.sendInput("\x1b");
		const dismissed = await snapshot();
		expect(dismissed.join("\n")).not.toContain("No downtime recorded");
		const historyRow = dismissed.findIndex(line => line.includes("Public incident history"));
		expect(historyRow).toBeGreaterThanOrEqual(0);
		const historyCol = dismissed[historyRow]!.indexOf("Public incident history");
		for (const suffix of ["M", "m"]) terminal.sendInput(`\x1b[<0;${historyCol + 1};${historyRow + 1}${suffix}`);
		await snapshot();
		expect(opened).toEqual([]);
		expect(viewport.focusLink()).toBe(false);
	} finally {
		ui.stop();
		card.unmount();
	}
});

test("uses the active theme and makes every wrapped notice title line selectable", async () => {
	await initTheme(false, "unicode", undefined, undefined, undefined, "dark");
	const title = "F5 Distributed Cloud: Holiday maintenance pause for all production services";
	const notice = { id: "incident123", title };
	const day: TranscriptTooltip = {
		style: "uptime-day",
		lines: [
			{ text: "23 Nov 2026", heading: true },
			{ text: "No downtime recorded on this day." },
			{ text: "RELATED", tone: "muted", spaceBefore: true },
			{ text: title, notice },
		],
	};
	const popup = placeTranscriptTooltip(day, { row: 2, start: 62, end: 63 }, 120, 22)!;
	const plain = popup.lines.map(line => Bun.stripANSI(line));
	expect(popup.top).toBe(4);
	expect(popup.pointer).toMatchObject({ row: 3, col: 62 });
	expect(popup.pointer?.text).toContain("▲");
	expect(plain.map(line => visibleWidth(line))).toEqual(Array(8).fill(52));
	expect(plain.slice(1, -1).map(line => line.slice(1, -1).trim())).toEqual([
		"23 Nov 2026",
		"No downtime recorded on this day.",
		"",
		"RELATED",
		"F5 Distributed Cloud: Holiday maintenance pause",
		"for all production services",
	]);
	expect(popup.lines[4]).toContain(theme.fg("muted", "RELATED"));
	expect(popup.lines[5]).toContain(theme.fg("mdLink", "F5 Distributed Cloud: Holiday maintenance pause"));
	expect(popup.lines[5]).not.toContain("\x1b]8;");
	expect(popup.notices).toEqual([
		{ row: 9, start: popup.left + 2, end: popup.left + 49, notice },
		{ row: 10, start: popup.left + 2, end: popup.left + 29, notice },
	]);
	const previousLevel = chalk.level;
	chalk.level = 1;
	try {
		const hovered = placeTranscriptTooltip(day, { row: 2, start: 62, end: 63 }, 120, 22, {
			row: 10,
			col: popup.left + 2,
		})!;
		expect(hovered.lines[5]).toContain("\x1b[4m");
		expect(hovered.lines[6]).toContain("\x1b[4m");
	} finally {
		chalk.level = previousLevel;
	}

	const compact = placeTranscriptTooltip(day, { row: 5, start: 27, end: 28 }, 28, 7)!;
	expect(compact.left).toBe(0);
	expect(compact.top).toBe(0);
	expect(compact.pointer).toBeUndefined();
	expect(compact.lines.slice(1, -1).map(line => Bun.stripANSI(line).slice(1, -1).trim())).toEqual([
		"23 Nov 2026",
		"No downtime recorded on",
		"this day.",
	]);
});

test("wraps long notice titles and exposes an incident's separately published impact", async () => {
	await initTheme(false, "unicode");
	const major: StatusNotice = {
		id: "major",
		kind: "incident",
		name: "Intermittent errors accessing the customer portal and dashboard",
		status: "investigating",
		impact: "major",
		publishedAt: "2026-12-25T12:00:00Z",
		start: "",
		end: "",
		link: "",
		affected: [],
		updates: [],
	};
	const other = { ...major, id: "other", name: "Routine advisory", impact: "none" };
	const card = new CloudstatusCardComponent(
		"cloud",
		{
			...report,
			operation: "incidents",
			briefing: { ...report.briefing!, incidents: [major, other] },
		},
		() => {},
	);
	card.setExpandedRows(new Set(["cloud:incidents"]));
	const view = () =>
		card
			.render(38)
			.map(line => Bun.stripANSI(line))
			.join(" ")
			.replace(/\s+/g, " ");
	expect(view()).toContain(major.name);
	expect(card.rowDisclosures.some(row => row.id === "cloud:notice:incident:major")).toBe(false);
	card.setExpandedRows(new Set(["cloud:incidents"]));
	const expanded = view();
	expect(expanded).toContain("Impact · Major");
	expect(expanded.split(major.name)).toHaveLength(2);
});

test("omits undated trailing cells from the published uptime calendar", async () => {
	const fixture = calendarResponse("dns", 1);
	const month = fixture.months[2]!;
	const future = { color: "#ebedf0" };
	const calendar = {
		...fixture,
		months: [...fixture.months.slice(0, 2), { ...month, days: [...month.days.slice(0, 2), future, future] }],
	};
	const client = new StatuspageClient(undefined, { fetch: async () => Response.json(calendar) });
	const result = await client.uptimeCalendar("dns", 1);
	expect(result.months[2]?.days.map(day => day.date)).toEqual(["2026-12-01", "2026-12-02"]);

	calendar.months[2]!.days.splice(0, 1, future);
	await expect(client.uptimeCalendar("dns", 1)).rejects.toThrow("invalid uptime calendar data");
});
