import { expect, spyOn, test } from "bun:test";
import { getKeybindings, setKeybindings } from "@f5-sales-demo/pi-tui";
import { KeybindingsManager } from "../src/config/keybindings";
import { CommandCenter } from "../src/modes/components/command-center";
import { initTheme, theme } from "../src/modes/theme/theme";
import { consoleInventoryLink } from "../src/services/console-inventory";
import { parseInventoryPath } from "../src/slash-commands/inventory-navigation";

test("reverses slide motion from the displayed divider and restores the content width", async () => {
	await initTheme(false, "unicode");
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
	});
	const measure = () => {
		const width = center.width(120);
		if (width) center.render(width, 20);
		return width;
	};
	try {
		expect(measure()).toBe(0);
		center.open();
		now = 45;
		const openingWidth = measure();
		expect(openingWidth).toBeGreaterThan(1);
		expect(openingWidth).toBeLessThan(18);
		now = 60;
		center.close();
		expect(measure()).toBe(openingWidth);
		now = 85;
		const closingWidth = measure();
		expect(closingWidth).toBeLessThan(openingWidth);
		now = 100;
		center.open();
		expect(measure()).toBe(closingWidth);
		now = 280;
		expect(measure()).toBe(18);

		expect(center.width(67)).toBe(67);
		center.focused = false;
		expect(center.width(67)).toBe(0);
		expect(measure()).toBe(18);
		now = 300;
		center.close();
		now = 480;
		expect(measure()).toBe(0);
	} finally {
		clock.mockRestore();
	}
});

test("sizes the dock to the longest expanded row in terminal cells", async () => {
	await initTheme(false, "unicode");
	const clock = spyOn(performance, "now").mockReturnValue(0);
	let active = false;
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
		docs: {
			available: () => true,
			active: () => active,
			scope: () => "width",
			current: () => undefined,
			navigation: () => [
				{
					id: "group:setup",
					label: "Setup",
					children: [{ id: "page:wide", label: "界".repeat(12), path: "setup.mdx", children: [] }],
				},
			],
			open: () => {
				active = true;
			},
			close() {},
		},
	});
	try {
		center.open();
		clock.mockReturnValue(200);
		expect(center.width(120)).toBe(18);
		center.handleInput("\r");
		expect(center.width(120)).toBe(18);
		center.handleInput("\x1b[B");
		center.handleInput("\x1b[C");
		expect(center.width(120)).toBe(31);
		expect(center.width(74)).toBe(24);
		center.handleInput("\x1b[D");
		expect(center.width(120)).toBe(18);
	} finally {
		clock.mockRestore();
	}
});

test("renders the parent sections in order and preserves their independent expansion state", async () => {
	await initTheme(false, "unicode");
	const center = new CommandCenter({ focus() {}, requestRender() {} });
	const titles = ["Statistics", "DNS", "Sites", "Load Balancers", "Shared Objects", "Security", "Network", "System"];
	const rows = (height = 20) =>
		center
			.render(36, height)
			.map(line => Bun.stripANSI(line).trim())
			.filter(line => line.startsWith(theme.nav.expand) || line.startsWith(theme.nav.collapse));
	const collapsed = (title: string) => `${theme.nav.expand} ${title}`;
	const expanded = (title: string) => `${theme.nav.collapse} ${title}`;

	expect(rows()).toEqual(titles.map(collapsed));
	center.open();
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	center.handleInput(" ");
	expect(rows().slice(0, 2)).toEqual([expanded("Statistics"), expanded("DNS")]);
	center.handleInput("\x1b[A");
	center.handleInput("\r");
	center.close();
	center.open();
	expect(rows().slice(0, 2)).toEqual([collapsed("Statistics"), expanded("DNS")]);
	center.handleInput("\x1b[B");
	center.handleInput("\r");
	center.handleInput("\x1b[A");

	for (let i = 0; i < titles.length - 2; i++) center.handleInput("\x1b[B");
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	expect(rows(4)).toEqual([collapsed("Security"), expanded("Network"), collapsed("System")]);
	center.handleInput("\x1b[A");
	center.handleInput("\r");
	expect(rows(4)).toEqual([collapsed("Security"), collapsed("Network"), collapsed("System")]);
	center.handleInput("\x1b[A");
	center.handleInput(" ");
	expect(rows(4)).toEqual([expanded("Security"), collapsed("Network"), collapsed("System")]);
});

test("honors remapped controls without decorating the focused row", async () => {
	await initTheme(false, "ascii");
	const original = getKeybindings();
	setKeybindings(
		KeybindingsManager.inMemory({
			"tui.select.down": "ctrl+n",
			"tui.select.confirm": "ctrl+y",
			"tui.select.cancel": "alt+x",
		}),
	);
	try {
		const center = new CommandCenter({ focus() {}, requestRender() {} });
		center.focused = true;
		const frame = () => center.render(36, 20);
		const selected = frame().find(line => Bun.stripANSI(line).trim() === "+ Statistics");
		expect(selected).toBeDefined();
		expect(frame().join("\n")).not.toContain(theme.getBgAnsi("selectedBg"));
		expect(selected).not.toContain("\x1b[4m");
		expect(Bun.stripANSI(frame().join("\n"))).toContain("Alt+X Close");
		expect(Bun.stripANSI(frame().join("\n"))).toContain("Ctrl+Y Toggle");
		center.handleInput("\x0e");
		center.handleInput("\x19");
		expect(frame().some(line => Bun.stripANSI(line).trim() === "- DNS")).toBeTrue();
		expect(center.dividerGlyph).toBe("|");
	} finally {
		setKeybindings(original);
		await initTheme(false, "unicode");
	}
});

test("discloses System entries, keeps their labels readable, and returns focus to System", async () => {
	await initTheme(false, "unicode");
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
	});
	const items = [
		"File Management",
		"Certificate Management",
		"Platform",
		"Quotas",
		"Alert Receivers",
		"Tenant Overview",
		"Service Credentials",
	];
	const frame = (width = 36, height = 20) => center.render(width, height).map(line => Bun.stripANSI(line).trimEnd());
	center.open();
	expect(frame().some(line => items.some(item => line.includes(item)))).toBeFalse();
	for (let i = 0; i < 7; i++) center.handleInput("\x1b[B");
	center.handleInput("\r");
	const shown = frame();
	const parentRow = shown.findIndex(line => line.includes(theme.nav.collapse) && line.endsWith("System"));
	expect(parentRow).toBeGreaterThanOrEqual(0);
	const children = shown.slice(parentRow + 1, parentRow + 1 + items.length);
	expect(children.map(line => line.trim())).toEqual(items);
	expect(children[0]!.indexOf(items[0]!)).toBeGreaterThan(shown[parentRow]!.indexOf("System"));

	center.handleInput("\x1b[B");
	center.handleInput("\r");
	expect(frame(36, 3).some(line => line.trim() === "File Management")).toBeTrue();

	center.width(24);
	const continuation = frame(24).findIndex(line => line.trim() === "Management");
	expect(continuation).toBeGreaterThanOrEqual(0);
	const press = { button: 0, row: continuation, col: 9, release: false, wheel: null, motion: false, leftClick: true };
	center.routeMouse(press, continuation, 9);
	center.routeMouse({ ...press, release: true, leftClick: false }, continuation, 9);

	const narrow = frame(24, 6);
	expect(narrow.some(line => line.trim() === "Certificate")).toBeTrue();
	expect(narrow.some(line => line.trim() === "Management")).toBeTrue();
	center.handleInput("\x1b[D");
	expect(frame(36, 3).some(line => line.endsWith("System"))).toBeTrue();
	center.handleInput(" ");
	expect(frame().some(line => items.some(item => line.includes(item)))).toBeFalse();
});

test("discloses DNS and GSLB independently and keeps Zones alongside GSLB", async () => {
	await initTheme(false, "unicode");
	const center = new CommandCenter({ focus() {}, requestRender() {} });
	const collapsedGslb = `${theme.nav.expand} GSLB`;
	const expandedGslb = `${theme.nav.collapse} GSLB`;
	const gslbItems = ["Wide IPs", "Pools", "Monitors", "Topology"];
	const dnsRows = () => {
		const frame = center.render(36, 24).map(line => Bun.stripANSI(line));
		const dns = frame.findIndex(line => line.endsWith(" DNS"));
		const sites = frame.findIndex(line => line.endsWith(" Sites"));
		return frame.slice(dns + 1, sites);
	};
	center.open();
	expect(dnsRows()).toEqual([]);
	center.handleInput("\x1b[B");
	center.handleInput("\r");
	expect(dnsRows().map(line => line.trim())).toEqual([collapsedGslb, "Zones"]);
	center.handleInput("\x1b[B");
	center.handleInput(" ");
	const shown = dnsRows();
	expect(shown.map(line => line.trim())).toEqual([expandedGslb, ...gslbItems, "Zones"]);
	expect(shown[1]!.indexOf("Wide IPs")).toBeGreaterThan(shown[0]!.indexOf("GSLB"));

	center.handleInput("\x1b[B");
	center.handleInput("\x1b[D");
	center.handleInput("\r");
	expect(dnsRows().map(line => line.trim())).toEqual([collapsedGslb, "Zones"]);
	center.handleInput("\r");
	center.handleInput("\x1b[D");
	center.handleInput("\r");
	expect(dnsRows()).toEqual([]);
	center.handleInput("\r");
	expect(dnsRows().map(line => line.trim())).toEqual([expandedGslb, ...gslbItems, "Zones"]);
});

test("activates Wide IPs on a completed click using the canonical DNS inventory route", async () => {
	await initTheme(false, "unicode");
	const inventory: string[] = [];
	const center = new CommandCenter({
		focus: focused => {
			center.focused = focused;
		},
		requestRender() {},
		openInventory: args => {
			inventory.push(args);
		},
	});
	center.open();
	center.handleInput("\x1b[B");
	center.handleInput("\r");
	center.handleInput("\x1b[B");
	center.handleInput("\r");
	const width = center.width(36);
	const row = center.render(width, 20).findIndex(line => line.includes("Wide IPs"));
	expect(row).toBeGreaterThanOrEqual(0);
	const press = { button: 0, row, col: 9, release: false, wheel: null, motion: false, leftClick: true };
	center.routeMouse(press, row, 9);
	center.routeMouse({ ...press, row: row + 1, release: true, leftClick: false }, row + 1, 9);
	expect(inventory).toEqual([]);
	center.routeMouse(press, row, 9);
	center.routeMouse({ ...press, release: true, leftClick: false }, row, 9);
	expect(inventory).toHaveLength(1);
	const route = parseInventoryPath(inventory[0]!)?.route;
	expect(route?.scope).toEqual({ kind: "fixed", namespace: "system" });
	const base = "https://f5-sales-demo.console.ves.volterra.io";
	expect(consoleInventoryLink({ base, mode: "direct" }, route!, "system")?.url).toBe(
		`${base}/web/workspaces/dns-management/manage/dns_lb_management/dns_load_balancer`,
	);
});

test("the Docs row opens the preview and its close button closes only Docs", async () => {
	await initTheme(false, "unicode");
	let active = false;
	let opens = 0;
	let closes = 0;
	const center = new CommandCenter({
		focus: () => {},
		requestRender: () => {},
		docs: {
			available: () => true,
			active: () => active,
			scope: () => "test",
			current: () => undefined,
			navigation: () => [],
			open: () => {
				active = true;
				opens++;
			},
			close: () => {
				active = false;
				closes++;
			},
		},
	});
	const click = { button: 0, row: 2, col: 3, motion: false, release: false, leftClick: true, wheel: null };
	const release = { ...click, release: true, leftClick: false };
	center.width(120);
	expect(center.render(36, 20)[2]).not.toContain("×");
	center.routeMouse(click, 2, 3);
	center.routeMouse(release, 2, 3);
	expect(opens).toBe(1);
	expect(center.render(36, 20)[2]).toContain("×");
	center.routeMouse(click, 2, 34);
	center.routeMouse(release, 2, 3);
	expect(closes).toBe(0);
	center.routeMouse(click, 2, 34);
	center.routeMouse(release, 2, 34);
	expect(closes).toBe(1);
	expect(center.render(36, 20)[2]).not.toContain("×");
});

test("Docs opens the homepage and exposes nested pages to keyboard and pointer navigation", async () => {
	await initTheme(false, "unicode");
	let focused = false;
	const paths: Array<string | undefined> = [];
	const inventory: string[] = [];
	const center = new CommandCenter({
		focus: active => {
			focused = active;
			center.focused = active;
		},
		requestRender() {},
		openInventory: args => inventory.push(args),
		docs: {
			available: () => true,
			active: () => true,
			scope: () => "test",
			current: () => paths.at(-1),
			navigation: () => [
				{
					id: "group:setup",
					label: "Setup",
					path: "en/setup/index.mdx",
					children: [{ id: "page:guide", label: "Start here", path: "en/setup/guide.mdx", children: [] }],
				},
				{ id: "page:next", label: "Next", path: "en/next.mdx", children: [] },
			],
			open: path => paths.push(path),
			close() {},
		},
	});
	const render = () => center.render(36, 18).map(line => Bun.stripANSI(line).trimEnd());
	center.width(120);
	const click = (row: number, col: number) => {
		const event = { button: 0, row, col, motion: false, release: false, leftClick: true, wheel: null };
		center.routeMouse(event, row, col);
		center.routeMouse({ ...event, release: true, leftClick: false }, row, col);
	};
	expect(render().join("\n")).not.toContain("Setup");
	click(2, 4);
	expect(focused).toBe(true);
	expect(paths).toEqual([undefined]);
	expect(render().join("\n")).toContain("Setup");
	expect(render().join("\n")).not.toContain("Start here");
	center.handleInput("\x1b[B");
	center.handleInput("\x1b[C");
	expect(render().join("\n")).toContain("Start here");
	center.handleInput("\x1b[B");
	center.handleInput("\r");
	expect(paths.at(-1)).toBe("en/setup/guide.mdx");
	click(2, 4);
	expect(paths.at(-1)).toBeUndefined();
	click(2, 1);
	expect(render().join("\n")).not.toContain("Setup");
	const clickLabel = (label: string) => {
		const row = render().findIndex(line => line.trim().endsWith(label));
		expect(row).toBeGreaterThan(0);
		click(row, 8);
	};
	clickLabel("DNS");
	clickLabel("GSLB");
	clickLabel("Wide IPs");
	expect(parseInventoryPath(inventory[0]!)?.route?.scope).toEqual({ kind: "fixed", namespace: "system" });
	click(2, 4);
	expect(
		render().join(
			"\
",
		),
	).toContain("Setup");
	expect(
		render().join(
			"\
",
		),
	).toContain("Wide IPs");
});
