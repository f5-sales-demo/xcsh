import { expect, test } from "bun:test";
import { TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import chalk from "chalk";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { CloudstatusCardComponent } from "../src/modes/components/cloudstatus-card";
import { renderRegionalEdgeMap } from "../src/modes/components/regional-edge-map";
import { placeTranscriptTooltip, type TranscriptTooltip } from "../src/modes/components/transcript-tooltip";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme, theme } from "../src/modes/theme/theme";
import type { CloudstatusReport } from "../src/services/cloudstatus/briefing";
import {
	F5_STATUSPAGE,
	type StatusGroup,
	type StatusNotice,
	StatuspageClient,
} from "../src/services/cloudstatus/statuspage";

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

test("loads published 90-day and shorter uptime bands only when the service section opens", async () => {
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
	const expanded = new Set<string>();
	card.setExpandedRows(expanded);
	expect(
		card
			.render(126)
			.map(line => Bun.stripANSI(line))
			.join("\n"),
	).not.toContain("Europe · 0");
	expect(calls).toEqual([]);
	expanded.add("cloud:services");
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
		view(126)
			.split("\n")
			.find(line => line.includes("Services ·"))
			?.trimEnd()
			.endsWith("[✓]"),
	).toBe(true);
	expect(view(126)).not.toContain("Services · Operational");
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

test("shareable transcript disclosure focuses and expands the status section without a model", async () => {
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
	viewport.render(70);
	expect(viewport.focusActivity()).toBe(true);
	expect(viewport.navigate("\x1b[A", true)).toBe(true);
	expect(viewport.navigate("\x1b[A", true)).toBe(true);
	expect(viewport.navigate("\r", true)).toBe(true);
	const expanded = viewport
		.render(70)
		.map(line => Bun.stripANSI(line))
		.join("\n");
	expect(expanded).toContain("Europe · 0");
	expect(expanded).not.toContain("DNS service");
	expect(expanded).toContain("Current Incidents · None reported");
	expect(card.rowDisclosures.some(control => control.id === "cloud:incidents")).toBe(false);
	card.unmount();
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
		const collapsed = await snapshot();
		const service = collapsed.findIndex(line => line.includes("Service Status"));
		expect(service).toBeGreaterThanOrEqual(0);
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

test("keeps public PoP names and adds normalized rows and a green-dot map with authenticated data", async () => {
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
	expect(collapsed).toContain("PoPs · 5");
	expect(collapsed).not.toContain("Toronto");
	expect(card.rowDisclosures.some(control => control.id === "cloud:pops")).toBe(true);
	expanded.add("cloud:pops");
	card.setExpandedRows(expanded);
	const authenticated = lines().replace(/ {2,}\[✓\]$/gm, "");
	expect(authenticated).toContain("    North America · 4\n      Canada, Toronto, tr2-tor");
	expect(authenticated).toContain("      United States, VA, Ashburn, dc12-ash (?)");
	expect(authenticated).toContain("      Ashburn (b-dc12), VA, United States");
	expect(authenticated).not.toContain("39, -77 · Site state ONLINE");
	expect(
		card.rowDisclosures.find(control => control.id === "cloud:info:component:ashburn")?.tooltip?.lines[0]?.text,
	).toContain("39, -77 · Site state ONLINE");
	const map = card.render(112);
	expect(map.some(line => line.includes("Regional Edge map"))).toBe(true);
	expect(map.some(line => !line.includes("Regional Edge map") && line.includes(theme.fg("success", "●")))).toBe(true);
	expect(map.every(line => visibleWidth(line) <= 112)).toBe(true);
	expect(map.find(line => line.includes("Miami, FL, United States (Network)"))).toContain(
		theme.fg("muted", "Miami, FL, United States (Network)"),
	);
	expect(authenticated).toMatch(/^ {4}Oceania · 1/m);
	expect(authenticated).toContain("      Sydney, Australia");
	expect(authenticated.indexOf("North America")).toBeLessThan(authenticated.indexOf("Oceania"));
	expect(authenticated).not.toContain("Status · Operational");
	expect(authenticated).not.toContain("Toronto, Canada Edge PoP");
	expect(card.rowDisclosures.some(control => control.id === "cloud:component:toronto")).toBe(false);
	expect(card.rowDisclosures.some(control => control.id === "cloud:component:ashburn")).toBe(false);
	expect(card.rowDisclosures.some(control => control.id === "cloud:group:northamerica")).toBe(false);
	expect(lines()).not.toContain("dc12 Ashburn Edge PoP");
	card.report = { ...view, enrichment: undefined };
	const publicRows = lines().replace(/ {2,}\[✓\]$/gm, "");
	expect(publicRows).not.toContain("Regional Edge map");
	expect(publicRows).toContain(
		"    North America · 4\n      Ashburn (dc12), VA, United States\n      Toronto, Canada",
	);
	expect(publicRows).not.toContain("tr2-tor");
	card.unmount();
});

test("uses quadrant blocks for land detail and keeps the same cropped map in ASCII terminals", async () => {
	const sites = [
		{ name: "sao-paulo", latitude: -23.55, longitude: -46.63 },
		{ name: "antarctica", latitude: -75, longitude: 101 },
	];
	await initTheme(false, "unicode");
	const [legend, ...land] = renderRegionalEdgeMap(sites, 108);
	expect(Bun.stripANSI(legend!)).toContain("● 1 API site");
	expect(land.join("\n")).toMatch(/[▘▝▖▗]/u);
	expect(land.join("\n").match(/●/g)).toHaveLength(1);
	expect(land.every(line => visibleWidth(line) <= 108)).toBe(true);

	await initTheme(false, "ascii");
	const [asciiLegend, ...asciiLand] = renderRegionalEdgeMap(sites, 38);
	expect(Bun.stripANSI(asciiLegend!)).toContain("o 1 API site");
	expect(asciiLand.map(line => Bun.stripANSI(line)).every(line => /^[ .:+#o]*$/.test(line))).toBe(true);
	expect(asciiLand.join("\n").match(/o/g)).toHaveLength(1);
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
			operation: "uptime",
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
