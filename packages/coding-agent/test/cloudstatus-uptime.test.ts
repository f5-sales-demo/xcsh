import { expect, test } from "bun:test";
import { TUI, visibleWidth } from "@f5-sales-demo/pi-tui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal";
import { CloudstatusCardComponent } from "../src/modes/components/cloudstatus-card";
import { TranscriptViewport } from "../src/modes/components/transcript-viewport";
import { initTheme } from "../src/modes/theme/theme";
import type { CloudstatusReport } from "../src/services/cloudstatus/briefing";
import { F5_STATUSPAGE, type StatusGroup, StatuspageClient } from "../src/services/cloudstatus/statuspage";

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
	members: [{ id: "dns", name: "DNS", description: "DNS service", status: "operational", showcase: true }],
};
const groups = [
	services,
	{ id: "europe", name: "Europe PoPs", description: "", status: "operational", regional: true, members: [] },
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
	).not.toContain("Europe PoPs");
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
	expect(view(126)).not.toContain("ignored HTML");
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
	expect(view(126)).toContain("Partial outage · 6 min");
	expect(view(126)).toContain("A related incident");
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
	expect(expanded).toContain("Europe PoPs");
	expect(expanded).not.toContain("DNS service");
	expect(expanded).not.toContain("None reported");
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
		expect(details).toContain("Public F5 services");
		expect(details).toContain("DNS");
		expect(details).not.toContain("None reported");
	} finally {
		ui.stop();
		card.unmount();
	}
});
